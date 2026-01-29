# Claude Context for Garry's List

## Project Overview

Garry's List is a 501(c)(4) civic engagement platform for the Bay Area and California. The app allows users to sign up, get verified by uploading donation receipts, and access members-only content.

## Architecture

### Models
- `User` - Authentication, verification status (unverified/pending_review/verified), admin flag
- `Post` - Blog posts with ActionText content, visibility (public/members_only), status (draft/published/archived)
- `Comment` - Threaded comments on posts (verified members only)
- `DonationReceipt` - Uploaded receipts for verification, status (pending/approved/rejected)
- `TeamMember` - Team page entries with photos
- `Session` - Rails 8 authentication sessions

### RAG & Content Models
- `ContentSource` - Articles, tweets, documents with metadata and thread fields (conversation_id, parent_content_source_id, relationship_type)
- `ContentChunk` - Text chunks with OpenAI embeddings for vector search
- `ContentBundle` - Groups related content (threads, quotes) for AI consumption
- `ContentBundleItem` - Bundle membership with role (root, quoted, thread_item, linked_article)
- `XAccount` - Tracked X/Twitter accounts with organization links
- `TweetLink` - Tweet→article relationships with sentiment analysis
- `Channel` - Content classification ontology (types: issue, race, proposition, politician, system). The "ignored" channel (type: system) marks non-political content
- `PostClassification` - Maps Post → Channel (inherited from bundles or manual)
- `XPost` - Cached tweets with `channel_id` FK for channel-based classification

### Key Controllers
- `PagesController` - Homepage, team page
- `PostsController` - Blog listing and show
- `VerificationsController` - Upload donation receipts
- `CommentsController` - Post comments (Turbo Stream)
- `Admin::*` - Admin panel controllers

### Authentication
- Uses Rails 8 built-in authentication generator
- Google OAuth via `oauth2` gem (OauthController)
- Custom registration flow (RegistrationsController)

### Key Services
- `XApiService` - Twitter API v2 client (fetch_user_tweets, fetch_thread, search_user_tweets for Pro tier)
- `ThreadIngestionService` - Recursive tweet ingestion with inline URL crawling and bundle creation (v0.11)
- `ContentMediaProcessor` - Unified media handling (tweet attachments, article og:images, OCR)
- `ContentBundleBuilder` - Simple bundle creation for non-tweets, existing bundle lookup (simplified v0.11)
- `ContentBundleFormatter` - Generates structured markdown for AI
- `PostGenerationService` - Claude Opus generates blog posts from bundles (v0.8)
- `PostWorthinessEvaluator` - Filters bundles for political/civic relevance (v0.8), auto-rejects replies without remarkable engagement (v0.9.2)
- `PoliticsFilterService` - LLM classification for political/civic content
- `FirecrawlService` - Web scraping via Firecrawl API
- `AffinityScoreAgent` - LLM-based content scoring (-100 to +100)
- `ChannelClassificationService` - Two-pass classifier (keywords then Haiku LLM) for content channels
- `BlogPostRagService` - Syncs published Posts to RAG as ContentSources (v0.9)
- `SyncPostToRagJob` - Async job for Post→RAG sync with concurrency guard (v0.9)

### Chat Tools (v0.9.3)
- `SaveMemoryTool` - Saves distinctive user facts, activation signals, product feedback
  - Links memories to channels via `channel_id` FK
  - Categories: `issue`, `politician`, `group`, `personal`, `behavior`, `voting`, `civic`, `influence`, `product`
  - Only syncs to UserChannelPreference for explicit stance ("I support"/"I oppose")
- `UpdateUserProfileTool` - Updates core political profile (positions, admired/disliked politicians)
- `SearchKnowledgeTool` - RAG search for Garry's tweets, GrowSF articles, policy content

### RAG Sync Warning: Avoid Recursive Crawling
When syncing content to RAG (Posts, articles, etc.), **never follow links within the content**. This prevents infinite loops where:
1. Post A links to Post B
2. Syncing Post A tries to crawl Post B
3. Post B links back to Post A
4. Infinite loop

The BlogPostRagService extracts plain text only - it does NOT follow links within Post content. If you add new RAG services, follow this pattern.

## Design System

### Colors (Muted Patriotic Theme)
- Primary: Slate (slate-700, slate-800) - muted navy blue
- Accent: Rose (rose-700, rose-800) - muted red
- Text: Gray scale (gray-500 through gray-900)

### Logo
- Located at `app/assets/images/logo.png`
- Bear logo with "Garry's List" text and stars
- Current display size: 205x116px (1/3 of source)
- Source PNG: 616x347px

### Key Tailwind Notes
- Using Tailwind CSS v4 with CSS-first configuration
- Config in `app/assets/tailwind/application.css`
- Arbitrary values like `h-[174px]` require `bin/rails tailwindcss:build`
- For logo sizing, inline styles work more reliably than Tailwind classes

### Design Preferences
- **Horizontal rules**: Keep subtle/low contrast (use fog-dark color with opacity)
- **Chat citations**: Footnote numbers should be plain text (no link colors), just subtle gray superscripts
- **Chat font sizes**: Homepage widget uses 14px, full /chat page uses 16px
- **Nav links**: All nav links should be same color (earth), no special colors for Chat or Get Verified
- **Avoid boxes**: Don't wrap content in bordered boxes/cards unless absolutely necessary. Prefer open layouts.
- **Left align**: Prefer left-aligned text over centered text. Center alignment should be rare.

## Common Tasks

### Rebuild Tailwind CSS
```bash
bin/rails tailwindcss:build
```

### Crop/Edit Logo with ImageMagick
```bash
# Trim whitespace
magick logo.png -trim +repage logo.png

# Crop from left/top
magick logo.png -crop +10+10 +repage logo.png

# Check dimensions
sips -g pixelWidth -g pixelHeight logo.png
```

### Run Server
```bash
bin/rails server
```

## File Locations

- Views: `app/views/`
- Layout: `app/views/layouts/application.html.erb`
- Homepage: `app/views/pages/home.html.erb`
- Logo: `app/assets/images/logo.png`
- Tailwind config: `app/assets/tailwind/application.css`
- Routes: `config/routes.rb`
- Data science projects: `data_science/` - Each project gets a folder with README, logs reference, decisions
- Maintenance docs: `MAINTENANCE.md` - Rake tasks, troubleshooting, recovery procedures

### Data Science Convention
- **Code stays in Rails locations** (`lib/tasks/`, `app/services/`) for autoloading
- **Documentation lives in `data_science/`** with project READMEs
- Example: `twitter_archive:*` rake tasks are in `lib/tasks/twitter_archive.rake` but documented in `data_science/garrys_tweets/README.md`

### Seed Files & Embeddings
- **Gold standard seeds**: `seeds:export`, `seeds:import`, `seeds:upload`, `seeds:download`
- **RAG embeddings**: `rag:rebuild` (idempotent - syncs posts + generates all embeddings)
- **ContentChunks are NOT exported** - regenerate with `rag:rebuild` after import
- See **MAINTENANCE.md** for full rake task documentation

## Verification Flow

1. User signs up (unverified)
2. User uploads donation receipts at `/verification`
3. Admin reviews receipts in admin panel
4. When approved receipts total $1,000+, user becomes verified
5. Verified users can comment and access members-only posts

## Prompt Evaluation System

The chat agent's behavior is tested via prompt evals in `test/evals/`. These are real API calls that verify the agent behaves correctly.

### Running Evals

```bash
# Run all evals (costs money - real API calls)
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb

# Run specific category
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n /tool_usage/
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n /voice_fidelity/

# Use cached responses (faster iteration)
PROMPT_EVAL=1 EVAL_CACHE=1 bin/rails test test/evals/eval_test.rb
```

### Test Categories

| Category | What It Tests |
|----------|---------------|
| `tool_usage` | Correct tool calls (save_memory, update_profile, etc.) |
| `voice_fidelity` | Sounds like Garry - direct, specific, no filler |
| `onboarding` | New vs returning user handling |
| `disagreement` | Maintains positions while staying curious |
| `group_recommendations` | Only recommends from approved sources |

### When to Run Evals

- **Before/after prompt changes** - Verify you didn't break existing behavior
- **Adding new behavior** - Write the eval first, then update the prompt
- **Debugging agent issues** - Add a case that reproduces the bug

### Adding New Eval Cases

1. Create a YAML file in `test/evals/cases/<category>/`
2. Define user state, message, and expectations
3. Run: `PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n test_<category>_<name>`

See `test/evals/README.md` for full documentation.

### Test Fixtures for Knowledge-Dependent Evals

**CRITICAL**: Never use development database content for evals. Always create test fixtures.

Evals that test search/RAG behavior need deterministic fixtures:

1. **Add content to `test/fixtures/content_sources.yml`** - Use simplified versions of real content
2. **Generate embeddings**: `bin/rails test:generate_chunk_fixtures`
3. **Update eval queries** to match fixture content exactly

**Why fixtures matter:**
- Development DB content changes constantly
- Evals must be reproducible and deterministic
- Test database has no embeddings unless you create fixtures
- Fixtures let you control exactly what the search returns

**Example workflow:**
```bash
# 1. Add content source fixture with specific searchable terms
# 2. Generate embeddings (commits to content_chunks.yml)
bin/rails test:generate_chunk_fixtures

# 3. Write eval case that queries for those specific terms
# 4. Run the eval
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n /rich_embeds/
```

**Finding good fixture content:**
- Look at development DB for representative examples
- Simplify to essential searchable terms
- Keep content short but distinctive enough for vector search

### Writing New Eval Tests

**Parallelization is REQUIRED for LLM evals.** Always add this to new eval test classes:

```ruby
# LLM evals are I/O bound (waiting on API), so parallelize aggressively
parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0)
```

This runs 8 eval cases concurrently, dramatically reducing total runtime.

### Running Evals Properly

Due to non-deterministic LLM calls and judges:

1. **Always use verbose logging**: `EVAL_VERBOSE=1`
2. **Run in background**: Use `run_in_background: true` with Task tool or `&` in bash
3. **Monitor and report progress**: Tail the output, explain what's happening, share your analysis of failures

```bash
# Run evals in background with verbose output
PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/eval_test.rb -n /category/ &

# Monitor progress
tail -f /path/to/output
```

When monitoring evals, report:
- Which test is running
- What tool calls the agent made
- What the search returned
- Whether the response met expectations
- Your analysis of any failures and potential fixes

## Architecture Decisions

When making architectural decisions (database schema, service patterns, API design, etc.), always:
1. Document the decision and alternatives considered
2. Explain the rationale for the chosen approach
3. Note any tradeoffs or future considerations

This helps maintain context across sessions and ensures design choices are understood.

### Recursive Ingestion Pipeline (v0.11.0)

**Architecture: Two-Level Recursive Processing**
- `process_post()` - Entry point: handles bundle creation + thread detection
- `ingest_tasks()` - Content processing: media, URLs, quotes (no bundle creation)

**Key Behaviors:**
- **Reposts**: Reposted tweet becomes bundle root (not Garry's repost), even if mid-thread
- **Quotes**: Full recursive `process_post()` call (can trigger their own threads)
- **Thread items**: Only run `ingest_tasks()` (no bundle creation, no thread-of-thread check)
- **Replies**: No bundle created unless reposted by @garrytan
- **URLs**: Crawled INLINE during recursion (not batched at end)

**State Tracking (prevents duplicates):**
```ruby
@processed_tweets = {}        # tweet_id → ContentSource
@processed_urls = {}          # url → ContentSource
@processed_conversations = Set.new  # conversation_ids
```

**Thread Context for Reposts** - When Garry reposts a mid-thread reply, the ENTIRE thread is fetched for context. The reposted tweet stays as bundle root, but all thread items (earlier and later) are added as `thread_context` role.

**Quote Depth Limit** - Follows nested quotes up to 2 levels deep. Handles quote-of-quote scenarios without infinite recursion.

**Bundle Context for AI** - When SearchKnowledgeTool finds a tweet with thread/quote context, it returns the full formatted bundle markdown instead of just matching chunks. AI sees complete context to understand relationships.

**Key Files:**
- `app/services/thread_ingestion_service.rb` - Recursive ingestion with `process_post()` + `ingest_tasks()`
- `app/services/content_bundle_builder.rb` - Simple bundle lookup/creation for non-tweets
- `app/services/content_bundle_formatter.rb` - Markdown formatting for AI
- `app/models/content_bundle.rb` - Bundle model with `for_tweet()` finder
- `app/models/content_bundle_item.rb` - Roles: root, quoted, thread_item, thread_context, linked_article

### Automated Post Generation (v0.8.0)

**X Sync Pipeline - IMPORTANT: Posts are created at the END, not during sync**

The full sync pipeline runs in **sequential stages**:

```
Stage 1: FETCH TWEETS
   └── Fetch tweets from X API (full archive search)
   └── Cache in x_posts table

Stage 2: CLASSIFY (3-state: worthy/not_worthy/unclear)
   └── Batch classify 15 tweets per LLM call
   └── Returns: true (political), false (not), null (unclear)
   └── Saves confidence level: high/medium/low

Stage 3: INGEST WORTHY + UNCLEAR TWEETS
   └── For each worthy OR unclear tweet:
       ├── Create ContentSource record
       ├── Fetch thread context (self-replies)
       ├── Fetch quoted tweets
       ├── Fetch reposted tweets (with fallback if expansion missing)
       ├── Crawl linked URLs → download article + body images + OCR
       └── Create ContentBundle (AFTER all downloads complete)

Stage 3.5: VIDEO TRANSCRIPTION (optional)
   └── Transcribe videos using OpenAI Whisper API
   └── Non-blocking - runs after ingestion complete
   └── Skip with: skip_transcribe=true

Stage 4: GENERATE POSTS
   └── For each unevaluated bundle:
       ├── PostWorthinessEvaluator checks civic relevance
       └── If worthy → PostGenerationService creates draft post
```

**Why ingest unclear?** Borderline tweets might be relevant - let PostWorthinessEvaluator make the final call with full bundle context.

**Two Sync Modes:**

| | `rake x:debug` (BACKFILL/DEBUG) | Hourly Cron (`XIngestionJob`) |
|---|---|---|
| **Use case** | Backfill from a date, debugging | Production - runs automatically |
| **Fetches** | ALL tweets since specified date | Only NEW tweets since `last_tweet_id` |
| **Politics filter** | Yes - batch classifies (15/call) | Yes - same filter for @garrytan |
| **Speed** | Slow but verbose logging | Fast (only new tweets) |

**Why filter before ingesting?** Saves resources by not downloading articles, images, and running OCR for non-political tweets (~60% of content).

**Rake Tasks:**
- `rake x:debug[2026-01-01]` - Full pipeline with verbose logging (see flags below)
- `rake x:debug[2026-01-01,2026-01-15]` - Date range sync (Jan 1-15 only)
- `rake x:cron` - Trigger incremental sync manually
- `rake x:stats` - Show XPost statistics (includes 3-state breakdown)
- `rake x:fetch[2026-01-01]` - Fetch only (no classify/ingest)
- `rake x:classify` - Classify only
- `rake x:reclassify` - Clear and re-classify all tweets
- `rake posts:backfill` - Evaluate + generate posts for unevaluated bundles

**Debug Pipeline (`x:debug`) - For manual runs with verbose logging:**

```bash
# Basic usage - full pipeline (since_date to today)
bin/rails "x:debug[2026-01-01]"

# Date range - process only Jan 1-15
bin/rails "x:debug[2026-01-01,2026-01-15]"

# Skip stages 1-2 (X API fetch + classification) - use cached XPosts
skip_fetch=true bin/rails "x:debug[2026-01-01]"

# Skip video transcription (Stage 3.5)
skip_transcribe=true bin/rails "x:debug[2026-01-01]"

# Full reingest - DELETE processed data and re-create from scratch
# Only affects tweets in date range (preserves archive)
full_reingest=true bin/rails "x:debug[2026-01-01]"

# Combine flags
skip_fetch=true skip_transcribe=true bin/rails "x:debug[2026-01-01]"
```

| Flag | What it does |
|------|-------------|
| `skip_fetch=true` | Skip Stage 1-2 (uses cached XPosts, no X API calls) |
| `skip_transcribe=true` | Skip Stage 3.5 (video transcription via Whisper API) |
| `full_reingest=true` | Delete all processed data in date range and re-ingest from scratch |
| `inline_generate=true` | Generate posts inline after each bundle (Stage 4 catches remaining) |
| `sequential=true` | Run Stage 3 sequentially with full logging (default is concurrent) |

**Processing Order:** Always **newest first** - both API fetch and ingestion sort by date descending.

**What `full_reingest` deletes:**
- ContentMedia → **soft-deleted** (can restore, S3 files stay)
- ContentSources → hard-deleted (re-crawled via Firecrawl)
- ContentChunks → hard-deleted (re-generated embeddings)
- ContentBundles → hard-deleted (re-built relationships)
- Posts linked to bundles → hard-deleted (re-generated)

**What `full_reingest` preserves:**
- XPosts with `raw_api_response` (source data from X API)
- S3 files (orphaned but not deleted)
- Archive data (tweets before since_date)

**Hourly Cron Job** (`XSyncAllJob` → `XIngestionJob`) - PRODUCTION:
- Fetches only new tweets since last sync
- Applies politics filter (for @garrytan) - saves on article/image downloads
- Ingests political tweets with full context
- Creates bundles
- Evaluates worthiness + generates draft posts

**PostGenerationService** - Claude Opus generates full blog posts from content bundles. Uses tool_use to return structured content (title, subtitle, tldr, body, call_to_action, related_links, featured_image_index).

**Pure RT Filtering** - Tweets starting with "RT @" are filtered from available embeds since they're redundant with the original. Quote tweets (where Garry adds commentary) are kept.

**Thread Gathering for Reposts** - When Garry retweets a thread, ContentBundleBuilder now gathers all thread items from the reposted content, not just the root tweet.

**Linked Articles Query Fix** - ContentBundleBuilder section 5 now correctly queries `tweet_links.tweet_id IN (tweet_ids)` instead of `content_sources.id IN (tweet_ids)`.

**Key Files:**
- `app/services/post_generation_service.rb` - Opus-powered post generation
- `app/services/post_worthiness_evaluator.rb` - Filters bundles for civic relevance
- `app/jobs/x_ingestion_job.rb` - Hourly sync + post generation
- `lib/tasks/x.rake` - Manual sync tasks
- `config/recurring.yml` - Solid Queue cron configuration

### Idempotent Re-ingest Principle

**Goal: Get MORE content, never LOSE content, no duplicates.**

Re-ingest and refresh operations must be:
1. **Additive** - Discover and add missing content (new images, quotes, articles)
2. **Non-destructive** - Never delete existing content that was successfully processed
3. **Idempotent** - Running twice produces same result; skip already-processed items

**Implementation patterns:**
- Check `source.content_media.exists?(original_url: url)` before downloading
- Use `ContentSource.url_exists?(url)` before crawling articles
- Use DB unique indexes as safety net (`content_media(source_id, original_url)`)
- `rescue ActiveRecord::RecordNotUnique` to find existing records gracefully

**Re-ingest from admin panel should:**
- Re-fetch fresh data from APIs (X, Firecrawl)
- Re-run media processing (may find new images with improved prompts/filters)
- Skip downloading media that already exists
- Add newly-discovered content to existing bundle

### Channel-Based Classification (v0.10.0)

**Replaces binary worthiness with channel assignment.** Instead of "is this political?" (binary), the classifier asks "which channel?" and assigns a specific Channel record or "ignored".

**3-state output:**
- `channel_id` = real channel → political, ingest it (`garrylist_worthy: true`)
- `channel_id` = "ignored" channel → not political, skip (`garrylist_worthy: false`)
- `channel_id` = nil + classified_at set → unclear, still ingest (`garrylist_worthy: nil`)

**Legacy compatibility:** `garrylist_worthy` boolean is still populated for backward compat. New code should use `channel_id`.

**Scopes:**
```ruby
XPost.worthy         # garrylist_worthy = true
XPost.not_worthy     # garrylist_worthy = false
XPost.unclear        # garrylist_worthy = nil AND classified_at != nil
XPost.should_ingest  # worthy OR unclear (excludes only not_worthy)
XPost.with_channel   # has a channel_id assigned
XPost.ignored        # classified into "ignored" system channel
```

**Key Files:**
- `app/services/x_post_classifier_service.rb` - Channel-based prompt, returns channel_name
- `app/models/x_post.rb` - `belongs_to :channel`, scopes
- `app/models/channel.rb` - `has_many :x_posts`, `find_or_create_ignored!`, system type
- `lib/tasks/x.rake` - Stage 2 uses channel classifier

### Concurrent Processing (v0.10.0)

**Two-priority queue system** for Solid Queue:

| Queue | Purpose | Threads |
|-------|---------|---------|
| `high` | User-facing: post generation, RAG sync, worthiness evaluation | 3 |
| `low` | Background: X sync, scraping, ingestion, classification, news crawl | `LOW_CONCURRENCY` env (default 5) |

**Fan-out by conversation:**
```
XIngestionJob (dispatcher)
  → fetch all tweets
  → classify into channels
  → group by conversation_id
  → enqueue TweetIngestionJob per conversation → low queue
  → workers process conversations in parallel
```

**x:debug modes:**
- Default: concurrent (fans out to workers)
- `sequential=true bin/rails "x:debug[2026-01-01]"`: sequential with full logging

**Race condition safety (DB unique indexes):**
- `content_bundle_items(bundle_id, source_id)` - prevents duplicate items
- `content_media(source_id, original_url) WHERE deleted_at IS NULL` - prevents duplicate media
- `posts(content_bundle_id) WHERE NOT NULL` - one post per bundle
- `rescue ActiveRecord::RecordNotUnique` in ThreadIngestionService finds existing records

**Key Files:**
- `config/queue.yml` - Two worker groups (high + low)
- `app/jobs/tweet_ingestion_job.rb` - Per-conversation parallel job
- `app/jobs/x_ingestion_job.rb` - Dispatcher with sequential/concurrent modes
- `app/jobs/generate_post_from_bundle_job.rb` - Stability delay + dedup

### Error Discipline (v0.10.0)

**Principle: Every exception reaches Sentry.** No silent swallowing.

**ApplicationJob base class:**
- `before_perform` sets Sentry tags (job_class, queue, arguments)
- `retry_on ActiveRecord::Deadlocked` with polynomial backoff

**Service-level rescues:** Any `rescue => e` that continues MUST call `Sentry.capture_exception(e, level: :warning)`.

**Sentry Cron monitoring:** XSyncAllJob and NewsCrawlJob report check-ins.

**Convenience rake tasks:**
```bash
rake sentry:issues          # List top 10 unresolved
rake sentry:issue[ID]       # Show stack trace
rake sentry:resolve[ID]     # Mark resolved
```

**Daily operational loop:**
1. `rake sentry:issues` - check for unresolved errors
2. Read stack trace, understand root cause
3. Fix the code
4. Re-run affected job (idempotent)
5. Verify fix in Sentry
6. `rake sentry:resolve[ID]`

**Key Files:**
- `config/initializers/sentry.rb` - Enhanced config with traces_sampler
- `app/jobs/application_job.rb` - Sentry context, deadlock retry
- `lib/tasks/sentry.rake` - Terminal-based triage

### Solid Queue Monitoring

**Queue status tasks:**
```bash
rake queue:status        # One-time status check
rake queue:watch         # Live dashboard (refreshes every 3s)
rake queue:failures      # Detailed failure info with backtraces
rake queue:retry_failed  # Retry all failed jobs
rake queue:clear_failed  # Clear failed jobs without retrying
```

**Stuck job recovery:** Jobs claimed for >1 hour are likely stuck (worker died). Release them:
```bash
bin/rails runner "SolidQueue::ClaimedExecution.where('created_at < ?', 1.hour.ago).destroy_all"
```

**Web dashboard:** `/jobs` (admin only) - Mission Control for Solid Queue

**Key Files:**
- `lib/tasks/queue.rake` - Queue management tasks
- `config/initializers/mission_control.rb` - Dashboard auth config

### Video Transcription (v0.10.0)

**Whisper API Integration** - Transcribes video audio using OpenAI's Whisper API (~$0.006/minute).

**Non-Blocking Design:** Stage 3.5 runs after all tweets are ingested, not blocking the main pipeline.

**Large File Handling:** Videos >25MB have audio extracted via ffmpeg before API call.

**Key Files:**
- `app/services/video_transcriber.rb` - Whisper API + GracefulShutdown
- `lib/tasks/transcription.rake` - Batch processing (see MAINTENANCE.md)

### Error Recovery System (v0.11.0)

**Status Tracking** - All media and article processing tracks status:
- `ContentMedia.processing_status`: pending → downloading → downloaded → complete/error
- `ContentSource.crawl_status`: pending → crawling → crawled → complete/error
- `ContentBundle.completeness_status`: pending → incomplete/complete

**Error Fields:** `last_error`, `error_count` (max 3 retries), `last_attempted_at`

**Configuration** in `config/constants.yml` - retry counts, stuck thresholds, thread limits.

**Key Files:**
- `app/models/content_media.rb` - Status tracking, `mark_*!` methods
- `app/models/content_source.rb` - Crawl status tracking
- `app/models/content_bundle.rb` - Completeness checking
- `lib/tasks/recovery.rake` - Recovery tasks (see MAINTENANCE.md)

### Rich Chat Embeds (v0.9.1)

**Tweet Embeds** - Chat responses can include `{{tweet:URL}}` syntax which renders as embedded tweets using Twitter's widgets.js. Tweets are scaled to 60% via CSS transform with JS-based margin adjustment to eliminate whitespace.

**Link Cards** - Chat responses can include `{{card:URL}}` syntax which renders as compact link preview cards with og:image, title, and domain. Titles are cleaned to remove site attribution (e.g., "| GrowSF.org").

**Auto-embed Detection** - Plain Twitter/X URLs on their own line are automatically converted to tweet embeds.

**Key Files:**
- `app/helpers/application_helper.rb` - `markdown_with_chat_embeds()` handles embed syntax
- `app/views/shared/_link_card.html.erb` - Compact link card partial
- `app/views/layouts/chat.html.erb` - Twitter widgets.js and embed CSS
- `app/javascript/controllers/chat_controller.js` - Tweet height adjustment after render

### Fly.io Deployment (v0.9.3)

**Infrastructure:**
- **Fly.io** - Rails app with web + worker processes (Solid Queue)
- **Managed Postgres** - External managed database (NOT Fly Postgres) - scale via provider dashboard
- **AWS S3** - Image storage (bucket: `garryslist-prod`)
- **CloudFront** - CDN for images (optional, set `CLOUDFRONT_HOST` env var)

**Scaling Fly machines:**
```bash
# Web (user-facing)
fly scale vm performance-2x --process-group web
fly scale count web=2

# Workers (background jobs, scraping)
fly scale vm performance-2x --process-group worker
fly scale count worker=2
```

**Key Files:**
- `fly.toml` - Fly.io configuration (processes, health checks, VM size)
- `Dockerfile` - Production image with PostGIS client libs
- `config/database.yml` - Uses `DATABASE_URL` with derived URLs for cache/queue/cable
- `config/environments/production.rb` - Active Storage set to `:amazon`

**CloudFront URL Helper:**
- `Post#featured_image_url(size)` returns CDN URLs in production, nil in development
- Views use `post.featured_image_url(:card) || post.featured_image.variant(:card)` pattern

**Deployment:**
```bash
fly deploy                    # Deploy app
fly ssh console              # SSH into running container
fly logs                     # Tail logs
```

**Tweet Embeds** - Chat responses can include `{{tweet:URL}}` syntax which renders as embedded tweets using Twitter's widgets.js. Tweets are scaled to 60% via CSS transform with JS-based margin adjustment to eliminate whitespace.

**Link Cards** - Chat responses can include `{{card:URL}}` syntax which renders as compact link preview cards with og:image, title, and domain. Titles are cleaned to remove site attribution (e.g., "| GrowSF.org").

**Auto-embed Detection** - Plain Twitter/X URLs on their own line are automatically converted to tweet embeds.

**Key Files:**
- `app/helpers/application_helper.rb` - `markdown_with_chat_embeds()` handles embed syntax
- `app/views/shared/_link_card.html.erb` - Compact link card partial
- `app/views/layouts/chat.html.erb` - Twitter widgets.js and embed CSS
- `app/javascript/controllers/chat_controller.js` - Tweet height adjustment after render

## Working Style with Garry

### Communication
- **Just do it** - Don't explain what you're about to do, just do it. Garry will interrupt if something's wrong.
- **No over-confirmation** - Don't ask "should I proceed?" or "is this okay?" - execute and show results.
- **Be direct** - Skip the preamble and caveats.

### Git Commits
- **Don't commit too quickly** - Wait for confirmation that changes work before committing.
- **Batch related changes** - Multiple small fixes can go in one commit if they're related.
- **Ask before committing** - When making UI/styling changes, let Garry verify it looks right first.

**Pre-commit checklist (MANDATORY - do these BEFORE asking to commit):**
1. **Verify the work** - Run tests, or confirm the user has manually tested. Don't assume it works.
2. **Update related docs** - CLAUDE.md, TODOS.md, README if relevant. New rake tasks = update docs.
3. **Update VERSION + CHANGELOG together** - For feature work, bump VERSION file and add CHANGELOG entry. These must stay in sync.
4. **THEN ask permission** - Only after steps 1-3 are complete, ask "Ready to commit?"

**Versioning Policy (4-digit: MAJOR.MINOR.PATCH.MICRO):**
- **MICRO** (0.1.0.0 → 0.1.0.1): Super incremental - CSS tweaks, typo fixes, trivial changes
- **PATCH** (0.1.0.0 → 0.1.1.0): Medium changes - ~100 lines of code, small features, bug fixes
- **MINOR** (0.1.0.0 → 0.2.0.0): Major changes - large refactors, big features, architecture changes
- **MAJOR** (0.x.y.z → 1.0.0.0): Reserved for major milestones (e.g., public launch)

Never commit and push in one step without confirming the above.

### Database Modifications
- **NEVER run ad-hoc `rails runner` commands to modify data** - Use migrations for schema/data changes
- **Development DB is not a playground** - Don't modify data "just to see what happens"
- **Migrations > runner commands** - Even for one-off data fixes, create a migration so it's tracked and repeatable
- **If exploring data, use read-only queries** - `SELECT` and `.count` are fine; `UPDATE`/`DELETE` are not
- **Tests over console experiments** - If you need to verify behavior, write a test instead of mutating dev data

### UX Preferences
- **Stay in context** - After taking an action (delete, approve, reject, etc.), redirect back to where the user was, not to a default page. Use `redirect_back fallback_location:` or pass page/context params through forms.

### Planning Preference
- **Engineering complexity check** - At the END of a plan, before asking to proceed with implementation, ask "Is this over-engineered for what we want?" and speculate on whether the plan is appropriately engineered, over-engineered, or under-engineered. Give Garry a chance to simplify before starting work.

### Batch Processing & Long-Running Tasks

**Core Principles:**
1. **Interruptible** - Computer shutdown, network loss, or manual stop should never corrupt data
2. **Re-runnable** - Running the same task again should skip completed work and continue
3. **Observable** - Always know what's happening and what's left

**Log Format Standard:**
```
[2026-01-24 21:17:23] [TaskName] [ID/total] (pct%) ETA: Xm Ys - description (max 100 chars)
```
Example:
```
[2026-01-24 21:17:23] [OCR] [42/914] (4.6%) ETA: 118m 25s - Extracted 623 chars from media 735
```

**Rake Task Logging (MANDATORY - NO EXCEPTIONS):**

⚠️ **EVERY rake task that does batch processing MUST log to a file.** This is not optional. If you write a rake task without file logging, you are violating project standards.

- **MUST log to `log/<task_name>.log`** (gitignored, overwrites each run)
- **MUST tee to both stdout AND file** - so user sees output AND it's captured
- **MUST capture stderr** - errors often go to stderr and get lost
- **MUST use `file.sync = true`** for auto-flush (no buffering)
- **MUST have top-level begin/rescue** to catch and log fatal errors with backtrace
- **MUST print log file path at start** - so user knows where to look
- Inner rescue blocks should log `e.class`, `e.message`, AND first 3 backtrace lines

If you find a rake task without proper logging, fix it immediately.

**Standard pattern for all rake tasks:**
```ruby
task :my_task => :environment do
  log_file = Rails.root.join("log", "my_task.log")
  file = File.open(log_file, "w")
  file.sync = true

  # Tee stdout AND stderr to file
  original_stdout, original_stderr = $stdout, $stderr
  tee = ->(file, original, prefix = nil) {
    Class.new {
      define_method(:initialize) { |f, o, p| @file, @original, @prefix = f, o, p }
      define_method(:write) { |s| @file.write(@prefix ? "#{@prefix}#{s}" : s); @original.write(s) }
      define_method(:flush) { @file.flush; @original.flush }
    }.new(file, original, prefix)
  }
  $stdout = tee.call(file, original_stdout)
  $stderr = tee.call(file, original_stderr, "[STDERR] ")
  at_exit { $stdout = original_stdout; $stderr = original_stderr; file.close }

  log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}" }

  begin
    # ... task body ...
  rescue => e
    log.call "FATAL: #{e.class}: #{e.message}"
    log.call e.backtrace.join("\n")
    raise
  end
end
```

**Rake Tasks:** See **MAINTENANCE.md** for full task documentation (x:*, transcription:*, recovery:*, etc.)

**Graceful Shutdown Pattern:**
- Include `GracefulShutdown` concern in long-running services
- Define `kill_file_name` for a short, memorable name (e.g., "ocr", "crawler")
- Check `should_stop?` at the start of each iteration loop
- Task finishes current item, logs status, and exits
- **MUST clean up kill file after graceful shutdown** - call `cleanup_kill_file` before exiting so the file doesn't linger and block future runs

**Kill files:**
- Job-specific: `touch tmp/.kill.ocr` (stops only OCR)
- Global: `touch tmp/.kill` (stops ALL jobs)

**Current job names:**
| Job | Kill Command |
|-----|-------------|
| OCR | `touch tmp/.kill.ocr` |
| Transcriber | `touch tmp/.kill.transcribe` |
| Thread Enricher | `touch tmp/.kill.enricher` |
| Quote Fetcher | `touch tmp/.kill.quotes` |
| URL Crawler | `touch tmp/.kill.crawler` |
| Article Images | `touch tmp/.kill.images` |
| Media Import | `touch tmp/.kill.media_import` |
| Channel Classifier | `touch tmp/.kill.classifier` |

```ruby
class MyLongRunningService
  include GracefulShutdown

  def kill_file_name; "my_task"; end  # -> tmp/.kill.my_task

  def process_all
    cleanup_kill_file
    items = find_items_to_process
    log "[MyTask] #{kill_file_instructions}"

    items.find_each.with_index do |item, index|
      if should_stop?
        log_shutdown(->(msg) { log(msg) })
        report_shutdown(processed: @stats[:done], remaining: total - index, log_method: ->(msg) { log(msg) })
        return @stats
      end

      process_item(item)
    end
  end
end
```

**Idempotent Design:**
- Query for "items needing work" rather than "all items" (e.g., `where(ocr_completed_at: nil)`)
- Check existence before creating (e.g., `return if ContentSource.url_exists?(url)`)
- Use `find_or_create_by` or check-then-create patterns
- Store completion timestamps on records (`ocr_completed_at`, `crawled_at`, etc.)

**File Logging:**
- Always log to files in `log/` directory, not just stdout
- Use pattern: `log/twitter_archive/stage_name.log`
- Flush after each write so tailing works
- Include progress.json for machine-readable state

### Rate Limits & External APIs
- **Don't just accept constraints** - Push back on rate limits. Upgrade tiers if the math makes sense ($5k for 50 hours saved).
- **Smart retry logic** - Use exponential backoff for transient errors, but wait for actual reset time when rate limited.
- **Calculate time estimates** - Before starting a batch job, estimate total time so Garry can decide if it's worth it.

### Code Preferences
- **Staged pipelines** - Break complex imports into stages (filter → import → enrich → crawl → bundle → export) that can run independently.
- **Standalone tasks** - Each stage should have its own rake task for re-running without repeating earlier stages.
- **Progress persistence** - Write progress to JSON files so crashed jobs can report what was completed.
- **No inline progress with `\r`** - Never use carriage return (`print "\r..."`) for progress updates. Use regular `puts` so each line is visible and logs are readable.

### Testing
- **Always verify tests pass** - When writing tests, you're not done until all tests pass. Run the tests and confirm they work.
- **Test before committing** - Run the relevant test suite before updating changelog, architecture docs, or writing commits.
- **Eval tests for AI services** - Services that use LLM calls (PostGenerationService, AffinityScoreAgent, etc.) should have eval tests in `test/evals/`. Run with `PROMPT_EVAL=1`.

**CRITICAL: No external API calls in tests**

Tests should NEVER call real external APIs. External calls make tests slow, brittle, and waste expensive API credits (X API is especially costly at $5k/month for Pro tier).

**External Services & Test Handling:**

| Service | How Handled in Tests |
|---------|---------------------|
| X/Twitter API | Stubbed via `XApiService.any_instance.stubs(...)` in `test_helper.rb` |
| Firecrawl | Stubbed via `FirecrawlService.stubs(:scrape)` in `test_helper.rb` |
| Anthropic (LLM) | Stubbed via `AnthropicAdapter.any_instance.stubs(:chat)` in `test_helper.rb` |
| OpenAI (Embeddings) | Stubbed via `EmbeddingService.stubs(:embed)` in `test_helper.rb` |
| AWS S3 | Uses `:test` service (local disk) via `config.active_storage.service = :test` |
| Sentry | Disabled in test via `config.enabled_environments = %w[production]` |

**When writing new tests:**
- Global stubs are configured in `test/test_helper.rb` via Mocha gem
- Eval tests use `PROMPT_EVAL=1` to bypass LLM stubs for real prompt testing
- If a test needs real fixture data (not API calls), use `define_singleton_method` to mock specific methods
- For error handling tests, unstub then stub with error: `Service.unstub(:method); Service.stubs(:method).raises(Error)`

### Bash Guidelines

**IMPORTANT: Avoid commands that cause output buffering issues**
- DO NOT pipe output through `head`, `tail`, `less`, or `more` when monitoring or checking command output
- DO NOT use `| head -n X` or `| tail -n X` to truncate output - these cause buffering problems
- Instead, let commands complete fully, or use `--max-lines` flags if the command supports them
- For log monitoring, prefer reading files directly rather than piping through filters

**When checking command output:**
- Run commands directly without pipes when possible
- If you need to limit output, use command-specific flags (e.g., `git log -n 10` instead of `git log | head -10`)
- Avoid chained pipes that can cause output to buffer indefinitely

### Debugging
- **Listen to Garry's hypotheses first.** If Garry says "it's looking at the wrong queue" or points you in a direction, CHECK THAT FIRST before going down your own rabbit holes. He's usually right — he knows this codebase and has good instincts. Don't waste hours on fork supervisors and PostGIS adapters when the user already told you where the bug is.
- **Instrument early, theorize late.** When something isn't working, the first step should be adding debug logging to see what's actually happening — not reading gem source code and speculating about edge cases. Print what the code is doing, then reason about why.
- **Check the simple stuff first.** Config files, env vars, typos. The most common bugs are the dumbest ones.

### Decision Making
- **Document architecture decisions** in CLAUDE.md with rationale and tradeoffs.
- **Update this section** when learning new preferences about how Garry likes to work.

### Task & Documentation Management

**TODOS.md Priority System:**
- **P0: Blocking** - Cannot ship without this. Drop everything.
- **P1: Should do** - Important for quality. Do before other work.
- **P2: Must do before launch** - Required, but can sequence after P0/P1.
- **P3: Nice to have** - Would be good, but won't block launch.

**TODOS.md Conventions:**
- Add new tasks under appropriate priority section
- Move completed tasks to "## Completed" with version tag
- Keep descriptions concise (1-2 lines max)

**docs/ Directory:**
- Use `docs/` for long-range plans and design documents
- Active plans stay in `docs/` root
- Completed/superseded plans move to `docs/archived/`

**Plan Files (~/.claude/plans/):**
- SESSION plans - temporary working docs
- Promote important plans to `docs/` if they have lasting value

## Known Issues

### Solid Queue `queue.yml` — NEVER Use Comma-Separated Queue Strings

**This caused a multi-hour debugging session.** Solid Queue does NOT split comma-separated queue names. If you write:

```yaml
# BAD — workers silently poll for a queue literally named "high,default"
workers:
  - queues: "high,default"
```

Workers will start, register, heartbeat, and show "waiting for jobs in high,default" — everything looks healthy. But they never pick up any jobs because no queue is actually named `"high,default"`. Zero errors, zero warnings, completely silent failure.

```yaml
# GOOD — proper YAML array, each queue is a separate element
workers:
  - queues:
      - high
      - default
```

**Why it's hard to catch:** `ps` shows workers alive with CPU usage, `SolidQueue::Process` records exist with heartbeats, ready executions pile up, but claimed executions stay at zero. The only way to diagnose is to inspect the actual queue names the worker is polling with — `queues=["high,default"]` (one element) vs `queues=["high", "default"]` (two elements).

**This affects ALL environments** including production. If you see jobs stuck in `solid_queue_ready_executions`, check `config/queue.yml` first.

### Bash Command Construction
- Do NOT construct bash commands that mix `&&` chains with pipes like `| head` or `| tail`
- BAD: `echo "foo" && grep -r "x" app/ | head -20`
- GOOD: `(echo "foo" && grep -r "x" app/) | head -20`
- BETTER: Run grep separately without the echo
