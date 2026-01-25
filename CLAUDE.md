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
- `Channel` - Content classification ontology (types: issue, race, proposition, politician)
- `ContentClassification` - Maps ContentSource → Channel with confidence and method
- `PostClassification` - Maps Post → Channel (inherited from bundles or manual)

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
- `ThreadIngestionService` - Full context tweet ingestion (threads, quotes, reposts, URL crawling, media)
- `ContentMediaProcessor` - Unified media handling (tweet attachments, article og:images, OCR)
- `ContentBundleBuilder` - Assembles bundles from related tweets (threads, quotes, reposts, linked articles)
- `ContentBundleFormatter` - Generates structured markdown for AI
- `PostGenerationService` - Claude Opus generates blog posts from bundles (v0.8)
- `PostWorthinessEvaluator` - Filters bundles for political/civic relevance (v0.8)
- `PoliticsFilterService` - LLM classification for political/civic content
- `FirecrawlService` - Web scraping via Firecrawl API
- `AffinityScoreAgent` - LLM-based content scoring (-100 to +100)
- `ChannelClassificationService` - Two-pass classifier (keywords then Haiku LLM) for content channels
- `BlogPostRagService` - Syncs published Posts to RAG as ContentSources (v0.9)
- `SyncPostToRagJob` - Async job for Post→RAG sync with concurrency guard (v0.9)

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
- **Tweet seeds** are in `db/seeds/garrytan_tweets/` (sources + bundles committed, ~5MB)
- **Embeddings (content_chunks.json)** are NOT committed (121MB) - gitignored
- **On new deployments**, load seeds then regenerate ALL embeddings:
  ```bash
  bin/rails runner "load 'db/seeds/garrytan_tweets.rb'"
  bin/rails runner "ContentSource.find_each { |s| ContentIngestionService.new(s).ingest if s.content_chunks.empty? }"
  ```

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

### Thread & Quote Context (v0.6.7)

**Separate ContentSources with Relationships** - Each tweet is stored as its own ContentSource with relationship fields (conversation_id, parent_content_source_id, relationship_type). This enables deduplication, individual embeddings, and per-source TweetLinks.

**Thread Detection** - Uses Twitter's conversation_id to group threads, filters by author_id == in_reply_to_user_id for self-replies. Max 20 tweets per thread.

**Quote Depth Limit** - Follows nested quotes up to 3 levels deep. Handles quote-of-quote-of-quote scenarios without infinite recursion.

**Bundle Context for AI** - When SearchKnowledgeTool finds a tweet with thread/quote context, it returns the full formatted bundle markdown instead of just matching chunks. AI sees complete context to understand relationships.

**Key Files:**
- `app/services/thread_ingestion_service.rb` - Full context ingestion
- `app/services/content_bundle_builder.rb` - Assembles bundles
- `app/services/content_bundle_formatter.rb` - Markdown formatting
- `app/models/content_bundle.rb` - Bundle model with `for_tweet()` finder
- `app/services/chat_tools/search_knowledge_tool.rb` - Returns bundle context

### Automated Post Generation (v0.8.0)

**Hourly X Sync Pipeline** - Solid Queue cron job triggers full pipeline: X sync → bundle creation → worthiness evaluation → post generation. Only active X accounts are synced (currently just @garrytan).

**PostGenerationService** - Claude Opus generates full blog posts from content bundles. Uses tool_use to return structured content (title, subtitle, tldr, body, call_to_action, related_links, featured_image_index).

**Pure RT Filtering** - Tweets starting with "RT @" are filtered from available embeds since they're redundant with the original. Quote tweets (where Garry adds commentary) are kept.

**Thread Gathering for Reposts** - When Garry retweets a thread, ContentBundleBuilder now gathers all thread items from the reposted content, not just the root tweet.

**Linked Articles Query Fix** - ContentBundleBuilder section 5 now correctly queries `tweet_links.tweet_id IN (tweet_ids)` instead of `content_sources.id IN (tweet_ids)`.

**Key Files:**
- `app/services/post_generation_service.rb` - Opus-powered post generation
- `app/services/post_worthiness_evaluator.rb` - Filters bundles for civic relevance
- `app/jobs/generate_post_from_bundle_job.rb` - Background post generation
- `app/jobs/evaluate_post_worthiness_job.rb` - Worthiness check job
- `config/recurring.yml` - Solid Queue cron configuration

### Rich Chat Embeds (v0.9.1)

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

### UX Preferences
- **Stay in context** - After taking an action (delete, approve, reject, etc.), redirect back to where the user was, not to a default page. Use `redirect_back fallback_location:` or pass page/context params through forms.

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

**Graceful Shutdown Pattern:**
- Include `GracefulShutdown` concern in long-running services
- Define `kill_file_name` for a short, memorable name (e.g., "ocr", "crawler")
- Check `should_stop?` at the start of each iteration loop
- Task finishes current item, logs status, cleans up kill file, and exits

**Kill files:**
- Job-specific: `touch tmp/.kill.ocr` (stops only OCR)
- Global: `touch tmp/.kill` (stops ALL jobs)

**Current job names:**
| Job | Kill Command |
|-----|-------------|
| OCR | `touch tmp/.kill.ocr` |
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

### Testing
- **Always verify tests pass** - When writing tests, you're not done until all tests pass. Run the tests and confirm they work.
- **Test before committing** - Run the relevant test suite before updating changelog, architecture docs, or writing commits.
- **Eval tests for AI services** - Services that use LLM calls (PostGenerationService, AffinityScoreAgent, etc.) should have eval tests in `test/evals/`. Run with `PROMPT_EVAL=1`.

### Decision Making
- **Document architecture decisions** in CLAUDE.md with rationale and tradeoffs.
- **Update this section** when learning new preferences about how Garry likes to work.
