# CLAUDE.md Evolution & Deep Details

This document contains detailed implementation patterns, code examples, and verbose explanations that were removed from CLAUDE.md during compaction. Reference this when you need the full context.

## Table of Contents
- [Code Patterns & Examples](#code-patterns--examples)
- [Architecture Deep Dives](#architecture-deep-dives)
- [Operational Procedures](#operational-procedures)
- [Testing Details](#testing-details)
- [Working Style Details](#working-style-details)

---

## Code Patterns & Examples

### Rake Task Logging Pattern (MANDATORY)

Every batch-processing rake task MUST use this pattern:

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

**Requirements:**
- MUST log to `log/<task_name>.log` (gitignored, overwrites each run)
- MUST tee to both stdout AND file
- MUST capture stderr (errors often go to stderr)
- MUST use `file.sync = true` for auto-flush
- MUST have top-level begin/rescue with backtrace
- MUST print log file path at start
- Inner rescue blocks should log `e.class`, `e.message`, AND first 3 backtrace lines

### GracefulShutdown Service Pattern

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

**Key points:**
- Include `GracefulShutdown` concern
- Define `kill_file_name` for a short, memorable name
- Check `should_stop?` at the start of each iteration
- MUST clean up kill file after graceful shutdown

### ThreadIngestionService State Tracking

```ruby
@processed_tweets = {}        # tweet_id → ContentSource
@processed_urls = {}          # url → ContentSource
@processed_conversations = Set.new  # conversation_ids
```

These prevent duplicates during recursive processing.

### XPost Channel Scopes

```ruby
XPost.worthy         # garrylist_worthy = true
XPost.not_worthy     # garrylist_worthy = false
XPost.unclear        # garrylist_worthy = nil AND classified_at != nil
XPost.should_ingest  # worthy OR unclear (excludes only not_worthy)
XPost.with_channel   # has a channel_id assigned
XPost.ignored        # classified into "ignored" system channel
```

---

## Architecture Deep Dives

### Additional Models (Not in Main CLAUDE.md)

- `TeamMember` - Team page entries with photos
- `PostClassification` - Maps Post → Channel (inherited from bundles or manual)

### Controllers

- `PagesController` - Homepage, team page
- `PostsController` - Blog listing and show
- `VerificationsController` - Upload donation receipts
- `CommentsController` - Post comments (Turbo Stream)
- `Admin::*` - Admin panel controllers

### Key Files by Feature

**Recursive Ingestion:**
- `app/services/thread_ingestion_service.rb` - `process_post()` + `ingest_tasks()`
- `app/services/content_bundle_builder.rb` - Bundle lookup/creation
- `app/services/content_bundle_formatter.rb` - Markdown for AI
- `app/models/content_bundle.rb` - `for_tweet()` finder
- `app/models/content_bundle_item.rb` - Roles: root, quoted, thread_item, thread_context, linked_article

**Post Generation:**
- `app/services/post_generation_service.rb` - Opus-powered generation
- `app/services/post_worthiness_evaluator.rb` - Civic relevance filter
- `app/jobs/x_ingestion_job.rb` - Hourly sync
- `lib/tasks/x.rake` - Manual sync tasks
- `config/recurring.yml` - Solid Queue cron

**Channel Classification:**
- `app/services/x_post_classifier_service.rb` - Channel-based prompt
- `app/models/x_post.rb` - `belongs_to :channel`, scopes
- `app/models/channel.rb` - `find_or_create_ignored!`, system type

**Concurrent Processing:**
- `config/queue.yml` - Two worker groups (high + low)
- `app/jobs/tweet_ingestion_job.rb` - Per-conversation parallel job
- `app/jobs/generate_post_from_bundle_job.rb` - Stability delay + dedup

**Error Discipline:**
- `config/initializers/sentry.rb` - traces_sampler config
- `app/jobs/application_job.rb` - Sentry context, deadlock retry
- `lib/tasks/sentry.rake` - Terminal-based triage

**Queue Monitoring:**
- `lib/tasks/queue.rake` - Queue management tasks
- `config/initializers/mission_control.rb` - Dashboard auth

**Video Transcription:**
- `app/services/video_transcriber.rb` - Whisper API + GracefulShutdown
- `lib/tasks/transcription.rake` - Batch processing

**Error Recovery:**
- `app/models/content_media.rb` - Status tracking, `mark_*!` methods
- `app/models/content_source.rb` - Crawl status tracking
- `app/models/content_bundle.rb` - Completeness checking
- `lib/tasks/recovery.rake` - Recovery tasks

**Rich Chat Embeds:**
- `app/helpers/application_helper.rb` - `markdown_with_chat_embeds()`
- `app/views/shared/_link_card.html.erb` - Link card partial
- `app/views/layouts/chat.html.erb` - Twitter widgets.js
- `app/javascript/controllers/chat_controller.js` - Tweet height adjustment

**Fly.io Deployment:**
- `fly.toml` - Processes, health checks, VM size
- `Dockerfile` - PostGIS client libs
- `config/database.yml` - DATABASE_URL derivation
- `config/environments/production.rb` - Active Storage `:amazon`

### X Sync Pipeline - Full Stage Details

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

**Why filter before ingesting?** Saves resources by not downloading articles, images, and running OCR for non-political tweets (~60% of content).

### x:debug Flag Details

| Flag | What it does |
|------|-------------|
| `skip_fetch=true` | Skip Stage 1-2 (uses cached XPosts, no X API calls) |
| `skip_transcribe=true` | Skip Stage 3.5 (video transcription via Whisper API) |
| `full_reingest=true` | Delete all processed data in date range and re-ingest from scratch |
| `inline_generate=true` | Generate posts inline after each bundle (Stage 4 catches remaining) |
| `sequential=true` | Run Stage 3 sequentially with full logging (default is concurrent) |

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

### Two Sync Modes Comparison

| | `rake x:debug` (BACKFILL/DEBUG) | Hourly Cron (`XIngestionJob`) |
|---|---|---|
| **Use case** | Backfill from a date, debugging | Production - runs automatically |
| **Fetches** | ALL tweets since specified date | Only NEW tweets since `last_tweet_id` |
| **Politics filter** | Yes - batch classifies (15/call) | Yes - same filter for @garrytan |
| **Speed** | Slow but verbose logging | Fast (only new tweets) |

### CloudFront URL Helper

`Post#featured_image_url(size)` returns CDN URLs in production, nil in development.

Views use pattern:
```erb
<%= post.featured_image_url(:card) || post.featured_image.variant(:card) %>
```

### Video Transcription Details

- **Whisper API** - ~$0.006/minute
- **Non-blocking** - Stage 3.5 runs after all tweets ingested
- **Large files** - Videos >25MB have audio extracted via ffmpeg first

---

## Operational Procedures

### Sentry Daily Operational Loop

1. `rake sentry:issues` - check for unresolved errors
2. Read stack trace, understand root cause
3. Fix the code
4. Re-run affected job (idempotent)
5. Verify fix in Sentry
6. `rake sentry:resolve[ID]`

### Verification Flow

1. User signs up (unverified)
2. User uploads donation receipts at `/verification`
3. Admin reviews receipts in admin panel
4. When approved receipts total $1,000+, user becomes verified
5. Verified users can comment and access members-only posts

### Common Tasks

**Rebuild Tailwind CSS:**
```bash
bin/rails tailwindcss:build
```

**Crop/Edit Logo with ImageMagick:**
```bash
# Trim whitespace
magick logo.png -trim +repage logo.png

# Crop from left/top
magick logo.png -crop +10+10 +repage logo.png

# Check dimensions
sips -g pixelWidth -g pixelHeight logo.png
```

### Data Science Convention

- **Code stays in Rails locations** (`lib/tasks/`, `app/services/`) for autoloading
- **Documentation lives in `data_science/`** with project READMEs
- Example: `twitter_archive:*` rake tasks are in `lib/tasks/twitter_archive.rake` but documented in `data_science/garrys_tweets/README.md`

---

## Testing Details

### Why Fixtures Matter

- Development DB content changes constantly
- Evals must be reproducible and deterministic
- Test database has no embeddings unless you create fixtures
- Fixtures let you control exactly what the search returns

### When to Run Evals

- **Before/after prompt changes** - Verify you didn't break existing behavior
- **Adding new behavior** - Write the eval first, then update the prompt
- **Debugging agent issues** - Add a case that reproduces the bug

### Adding New Eval Cases

1. Create a YAML file in `test/evals/cases/<category>/`
2. Define user state, message, and expectations
3. Run: `PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n test_<category>_<name>`

### Example Fixture Workflow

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

Due to non-deterministic LLM calls:

1. **Always use verbose logging**: `EVAL_VERBOSE=1`
2. **Run in background**: Use `&` in bash
3. **Monitor and report progress**

```bash
PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/eval_test.rb -n /category/ &
```

When monitoring evals, report:
- Which test is running
- What tool calls the agent made
- What the search returned
- Whether the response met expectations
- Your analysis of any failures

### Writing New Tests

Global stubs configured in `test/test_helper.rb` via Mocha gem:
- Eval tests use `PROMPT_EVAL=1` to bypass stubs
- Use `define_singleton_method` for fixture data mocks
- For error tests: `Service.unstub(:method); Service.stubs(:method).raises(Error)`

---

## Working Style Details

### UX Preferences

**Stay in context** - After taking an action (delete, approve, reject, etc.), redirect back to where the user was, not to a default page. Use `redirect_back fallback_location:` or pass page/context params through forms.

### Rate Limits & External APIs

- **Don't just accept constraints** - Push back on rate limits. Upgrade tiers if the math makes sense ($5k for 50 hours saved).
- **Smart retry logic** - Use exponential backoff for transient errors, but wait for actual reset time when rate limited.
- **Calculate time estimates** - Before starting a batch job, estimate total time so Garry can decide if it's worth it.

### Code Preferences

- **Staged pipelines** - Break complex imports into stages (filter → import → enrich → crawl → bundle → export) that can run independently.
- **Standalone tasks** - Each stage should have its own rake task for re-running without repeating earlier stages.
- **Progress persistence** - Write progress to JSON files so crashed jobs can report what was completed.
- **No inline progress with `\r`** - Never use carriage return for progress updates. Use regular `puts` so each line is visible.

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

### Bash Guidelines (Full)

**Avoid commands that cause output buffering issues:**
- DO NOT pipe output through `head`, `tail`, `less`, or `more`
- DO NOT use `| head -n X` or `| tail -n X` to truncate output
- Instead, let commands complete fully, or use `--max-lines` flags
- For log monitoring, prefer reading files directly

**When checking command output:**
- Run commands directly without pipes when possible
- Use command-specific flags (e.g., `git log -n 10` not `git log | head -10`)
- Avoid chained pipes that can cause output to buffer indefinitely

### RAG Sync Warning (Full Context)

When syncing content to RAG (Posts, articles, etc.), **never follow links within the content**. This prevents infinite loops where:
1. Post A links to Post B
2. Syncing Post A tries to crawl Post B
3. Post B links back to Post A
4. Infinite loop

The BlogPostRagService extracts plain text only - it does NOT follow links within Post content.

---

*Last updated: 2026-01-29 (extracted from CLAUDE.md v0.11.0.2)*
