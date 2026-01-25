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

### Scenario 3: Two tweets are in the same thread (THE HARD ONE)

Tweet A is tweet #1 in a thread, Tweet B is tweet #5 in the same thread. Both trigger `fetch_and_process_thread()`.

```
Job A (tweet 1)                      Job B (tweet 5)
      │                                    │
      ▼                                    ▼
 Create tweet 1                       Create tweet 5
      │                                    │
      ▼                                    ▼
 Fetch thread → 1,2,3,4,5             Fetch thread → 1,2,3,4,5
      │                                    │
      ▼                                    ▼
 Create 2,3,4,5 (wins)                Create 1,2,3,4 (loses, finds existing)
      │                                    │
      ▼                                    ▼
 Crawl URLs (still running...)        Crawl URLs (maybe same URLs?)
      │                                    │
      ▼                                    ▼
 Build bundle (INCOMPLETE?)           Build bundle (ALSO INCOMPLETE?)
      │                                    │
      ▼                                    ▼
 Generate post???                     Generate post???
```

**The problem is NOT the record creation.** The rescue pattern handles that fine.

**The problem is bundle completion:**
1. Both jobs build bundles before all URLs are crawled
2. Both jobs might trigger post generation
3. A job that "loses" a race doesn't know if the "winner" is still working

**This is the core question: Who owns the bundle, and when is it "done"?**

#### Option A: Conversation-Level Locking

Only one job can work on a `conversation_id` at a time. Others wait or skip entirely.

```ruby
def with_conversation_lock(conversation_id)
  lock_key = "conversation:#{conversation_id}"

  # Try to acquire lock
  acquired = Rails.cache.write(lock_key, Process.pid, unless_exist: true, expires_in: 10.minutes)

  if acquired
    begin
      yield
    ensure
      Rails.cache.delete(lock_key)
    end
  else
    # Another job owns this conversation - skip
    Rails.logger.info "Skipping conversation #{conversation_id} - another job is processing"
    nil
  end
end
```

**Pro:** Clean ownership. No duplicate work.
**Con:** If Garry tweets 5 times in a thread, 4 jobs skip entirely. Need retry logic.

#### Option B: Two-Phase Pipeline (Ingest vs Bundle)

Separate "ingest content" from "build bundle + generate post":

```
Phase 1: TweetIngestionJob (parallel, races are fine)
    └── Creates ContentSources only
    └── Marks root tweet: needs_bundling_at = Time.current

Phase 2: BundleBuildJob (single worker, runs periodically)
    └── Finds tweets where needs_bundling_at < 2.minutes.ago (stability window)
    └── Builds bundles
    └── Triggers post generation
```

**Pro:** Bundles only built after content has "settled". No races on bundle building.
**Con:** Adds latency (must wait for stability window). More moving parts.

#### Option C: Bundle Ownership with Retry

When a job hits a race condition, it checks if someone else owns the bundle:

```ruby
def maybe_build_bundle(root_source)
  bundle = root_source.content_bundle

  if bundle.nil?
    # First job to finish - build the bundle
    bundle = ContentBundleBuilder.new(root_source).build
    bundle.update!(built_by_job_id: job_id, built_at: Time.current)
    return bundle
  end

  if bundle.built_at > 30.seconds.ago
    # Another job just built this - skip, let them handle post generation
    Rails.logger.info "Bundle recently built by another job, skipping"
    return nil
  end

  # Bundle exists but is old - rebuild to pick up any new content
  bundle = ContentBundleBuilder.new(root_source).rebuild!
  bundle
end
```

**Pro:** Handles races dynamically. Later jobs can "top up" incomplete bundles.
**Con:** Complex state machine. "30 seconds" is arbitrary.

#### Option D: Deduplicate at Queue Time (Recommended)

Before queueing TweetIngestionJobs, group tweets by `conversation_id`:

```ruby
def perform(x_account_id)
  tweets = fetch_tweets(x_account_id)

  # Group by conversation
  by_conversation = tweets.group_by { |t| t["conversation_id"] || t["id"] }

  by_conversation.each do |conversation_id, conversation_tweets|
    # Queue ONE job per conversation, passing all tweets
    ConversationIngestionJob.perform_later(
      x_account_id,
      conversation_id,
      conversation_tweets
    )
  end
end
```

Now each job processes a complete conversation. No races within a conversation.

**Pro:** Clean. Each conversation processed atomically.
**Con:** If a thread spans multiple sync windows, tweets from different syncs go to different jobs. Need conversation-level dedup anyway.

#### Decision: Option A + D Hybrid

1. **At queue time:** Group by conversation_id, queue one job per conversation
2. **At job time:** Acquire conversation lock before processing
3. **If lock fails:** Requeue with 30s delay (exponential backoff)
4. **Bundle building:** Only happens once, at end of the "winner" job

```ruby
class ConversationIngestionJob < ApplicationJob
  queue_as :tweet_ingestion

  def perform(x_account_id, conversation_id, tweets)
    with_conversation_lock(conversation_id) do
      # Process all tweets in this conversation
      tweets.each { |t| process_tweet(t) }

      # Build bundle once, at the end
      root = find_root_tweet(conversation_id)
      bundle = ContentBundleBuilder.new(root).build

      # Generate post if worthy
      if PostWorthinessEvaluator.worthy?(bundle)
        GeneratePostFromBundleJob.perform_later(bundle.id)
      end
    end
  rescue ConversationLocked
    # Another job has this conversation - retry later
    self.class.set(wait: 30.seconds).perform_later(x_account_id, conversation_id, tweets)
  end
end
```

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

## The Deeper Problem: Cross-Job Bundle Completion

The race condition on record creation is solved by unique indexes + rescue.

But there's a harder problem: **when is a bundle "done"?**

### Scenario: Incomplete Bundle

```
Job A starts processing tweet 1 (thread starter)
Job A creates tweets 1, 2, 3
Job A starts crawling URL from tweet 2 (slow - 10s)
                                            Job B starts processing tweet 2
                                            Job B finds tweets 1, 2, 3 already exist
                                            Job B has no URLs to crawl (Job A already collected them)
                                            Job B builds bundle
                                            Job B: "bundle is worthy!"
                                            Job B triggers post generation ← PROBLEM: URL not crawled yet
Job A finishes crawling URL
Job A builds bundle (but post already queued?)
```

The post gets generated with an incomplete bundle.

### Scenario: Duplicate Posts

```
Job A builds bundle, bundle is worthy, queues GeneratePostFromBundleJob(bundle_1)
Job B builds bundle, bundle is worthy, queues GeneratePostFromBundleJob(bundle_1)
```

Two post generation jobs for the same bundle. Race to create the Post.

### Mitigation: Post Generation Dedup

GeneratePostFromBundleJob should check if a Post already exists for this bundle:

```ruby
class GeneratePostFromBundleJob < ApplicationJob
  def perform(bundle_id)
    bundle = ContentBundle.find(bundle_id)

    # Dedup: skip if post already exists
    return if Post.exists?(content_bundle_id: bundle_id)

    # Or use a lock
    Post.transaction do
      return if Post.exists?(content_bundle_id: bundle_id)
      PostGenerationService.new(bundle).generate!
    end
  end
end
```

This doesn't solve incomplete bundles, but it prevents duplicate posts.

### Mitigation: Stability Window

Don't generate posts immediately. Wait for the bundle to "settle":

```ruby
class ContentBundle < ApplicationRecord
  def ready_for_post_generation?
    # Bundle hasn't been modified in 2 minutes
    updated_at < 2.minutes.ago
  end
end

# In TweetIngestionJob, instead of immediate post generation:
if bundle && PostWorthinessEvaluator.worthy?(bundle)
  # Schedule for later, after bundle has settled
  GeneratePostFromBundleJob.set(wait: 2.minutes).perform_later(bundle.id)
end
```

The job runs 2 minutes later and checks if the bundle is still the same.

## Decision: Hybrid Approach

**Recommendation:** Conversation-level coordination + stability window.

1. **Group by conversation at queue time** - One job per conversation_id
2. **Conversation lock at runtime** - Prevent parallel processing of same conversation
3. **Stability window for post generation** - Wait 2 min before generating posts
4. **Post generation dedup** - Check for existing Post before generating

## Code Changes Summary (Revised)

### New: `app/jobs/conversation_ingestion_job.rb`

```ruby
class ConversationIngestionJob < ApplicationJob
  queue_as :tweet_ingestion

  LOCK_TTL = 10.minutes
  RETRY_DELAY = 30.seconds

  def perform(x_account_id, conversation_id, tweets)
    @x_account = XAccount.find(x_account_id)
    @conversation_id = conversation_id

    with_conversation_lock do
      service = ThreadIngestionService.new(@x_account)
      root_source = nil

      # Process all tweets in this conversation
      tweets.each do |tweet|
        source = service.ingest_tweet_with_context(tweet)
        root_source ||= source  # First one processed is the root
      end

      return unless root_source

      # Build bundle ONCE at the end
      bundle = ContentBundleBuilder.new(root_source).build

      # Schedule post generation with stability delay
      if bundle && PostWorthinessEvaluator.worthy?(bundle)
        GeneratePostFromBundleJob.set(wait: 2.minutes).perform_later(bundle.id)
      end
    end
  end

  private

  def with_conversation_lock
    lock_key = "conversation_lock:#{@conversation_id}"

    acquired = Rails.cache.write(lock_key, job_id, unless_exist: true, expires_in: LOCK_TTL)

    if acquired
      begin
        yield
      ensure
        Rails.cache.delete(lock_key)
      end
    else
      # Another job owns this conversation - retry later
      Rails.logger.info "[ConversationIngestionJob] Conversation #{@conversation_id} locked, retrying in #{RETRY_DELAY}"
      self.class.set(wait: RETRY_DELAY).perform_later(@x_account.id, @conversation_id, tweets)
    end
  end
end
```

### Modified: `app/jobs/x_ingestion_job.rb`

```ruby
def perform(x_account_id)
  x_account = XAccount.find(x_account_id)
  tweets = fetch_tweets(x_account)

  # Group tweets by conversation
  # Standalone tweets use their own ID as "conversation"
  by_conversation = tweets.group_by { |t| t["conversation_id"] || t["id"] }

  by_conversation.each do |conversation_id, conversation_tweets|
    ConversationIngestionJob.perform_later(
      x_account_id,
      conversation_id,
      conversation_tweets
    )
  end

  # Update cursor immediately
  if tweets.any?
    x_account.update!(
      last_tweet_id: tweets.first["id"],
      last_synced_at: Time.current
    )
  end
end
```

### Modified: `app/jobs/generate_post_from_bundle_job.rb`

```ruby
class GeneratePostFromBundleJob < ApplicationJob
  queue_as :post_generation

  def perform(bundle_id)
    bundle = ContentBundle.find(bundle_id)

    # Dedup: skip if post already exists for this bundle
    if Post.exists?(content_bundle_id: bundle_id)
      Rails.logger.info "[GeneratePostFromBundleJob] Post already exists for bundle #{bundle_id}"
      return
    end

    # Check bundle hasn't been modified since we were queued (stability check)
    if bundle.updated_at > 1.minute.ago
      Rails.logger.info "[GeneratePostFromBundleJob] Bundle #{bundle_id} still being modified, requeueing"
      self.class.set(wait: 1.minute).perform_later(bundle_id)
      return
    end

    PostGenerationService.new(bundle).generate!
  end
end
```

### Modified: `app/services/thread_ingestion_service.rb`

Add RecordNotUnique rescues (still needed for cross-conversation races):

```ruby
def process_single_tweet(tweet, role:, parent:)
  # ... existing find_by_url check ...

  tweet_source = ContentSource.create!(...)
  # ... rest of method ...
rescue ActiveRecord::RecordNotUnique
  # Another job created this tweet, find and return it
  ContentSource.find_by_url(tweet_url).tap do |existing|
    update_thread_info(existing, tweet, role, parent) if existing
  end
end

def crawl_linked_url(url, tweet_source)
  # ... existing url_exists check ...

  linked_source = ContentSource.create!(...)
  # ... rest of method ...
rescue ActiveRecord::RecordNotUnique
  # Another job crawled this URL, find and link it
  ContentSource.find_by_url(url).tap do |existing|
    create_tweet_link(tweet_source, existing) if existing
  end
end
```

## Edge Case: New Tweet in Existing Conversation

What happens when Garry adds tweet #6 to a thread that was already processed?

```
Hour 1: Sync fetches tweets 1-5, conversation processed, bundle built, post generated
Hour 2: Sync fetches tweet 6 (new addition to thread)
```

**Current behavior:** Tweet 6 gets processed, ThreadIngestionService fetches the thread again, finds tweets 1-5 exist, updates thread_position for tweet 6, builds a NEW bundle.

**Problem:** The old Post was generated from the old bundle. Now there's a new bundle with more content.

**Options:**

1. **Rebuild and regenerate** - Detect that bundle changed significantly, regenerate the post
2. **Append mode** - Update the existing Post with new content (dangerous - could break published post)
3. **New post** - Generate a separate post for tweet 6 if it's worthy on its own
4. **Human review** - Flag for review: "Thread updated since post was generated"

**Recommendation:** Option 4 for now. Add `bundle_version` to Post, compare on regeneration, flag if different. Let humans decide if the new content warrants an update.

```ruby
class Post < ApplicationRecord
  def bundle_outdated?
    return false unless content_bundle
    content_bundle.updated_at > created_at
  end
end
```

This is a v2 concern. For now, accept that posts represent a point-in-time snapshot.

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
