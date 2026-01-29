# Claude Context for Garry's List

> **Deep Details:** See [docs/meta/CLAUDE-EVOLUTION.md](docs/meta/CLAUDE-EVOLUTION.md) for full code patterns, verbose explanations, and historical context.

## Project Overview
Garry's List is a 501(c)(4) civic engagement platform for the Bay Area and California. Users sign up, get verified by uploading donation receipts ($1,000+ threshold), and access members-only content.

## Architecture

### Core Models
- `User` - Auth, verification status (unverified/pending_review/verified), admin flag
- `Post` - Blog posts with ActionText, visibility (public/members_only), status (draft/published/archived)
- `Comment` - Threaded comments (verified members only)
- `DonationReceipt` - Receipts for verification (pending/approved/rejected)
- `Session` - Rails 8 authentication

### RAG & Content Models
- `ContentSource` - Articles, tweets, docs with thread fields (conversation_id, parent_content_source_id)
- `ContentChunk` - Text chunks with OpenAI embeddings for vector search
- `ContentBundle` - Groups related content (threads, quotes) for AI
- `ContentBundleItem` - Bundle membership with role (root, quoted, thread_item, linked_article, thread_context)
- `XAccount` - Tracked X/Twitter accounts
- `TweetLink` - Tweet→article relationships with sentiment
- `Channel` - Classification ontology (issue, race, proposition, politician, system). "ignored" = non-political
- `XPost` - Cached tweets with `channel_id` FK

### Key Services
| Service | Purpose |
|---------|---------|
| `XApiService` | Twitter API v2 (fetch_user_tweets, fetch_thread, search_user_tweets) |
| `ThreadIngestionService` | Recursive tweet ingestion with URL crawling + bundle creation |
| `ContentMediaProcessor` | Unified media handling (attachments, og:images, OCR) |
| `ContentBundleBuilder` | Bundle creation/lookup for non-tweets |
| `ContentBundleFormatter` | Structured markdown for AI |
| `PostGenerationService` | Claude Opus generates blog posts from bundles |
| `PostWorthinessEvaluator` | Filters bundles for civic relevance |
| `ChannelClassificationService` | Two-pass classifier (keywords then Haiku LLM) |
| `FirecrawlService` | Web scraping via Firecrawl API |
| `BlogPostRagService` | Syncs published Posts to RAG |

### Chat Tools
- `SaveMemoryTool` - Saves user facts, links to channels via `channel_id` FK. Categories: issue, politician, group, personal, behavior, voting, civic, influence, product
- `UpdateUserProfileTool` - Updates core political profile (positions, politicians)
- `SearchKnowledgeTool` - RAG search for tweets, articles, policy content

### Auth
- Rails 8 built-in auth + Google OAuth via `oauth2` gem
- Controllers: `OauthController`, `RegistrationsController`, `Admin::*`

## Design System

**Colors (Muted Patriotic):** Slate (700/800) primary, Rose (700/800) accent, Gray scale text

**Logo:** `app/assets/images/logo.png` - Bear with "Garry's List" text, 205x116px display

**Tailwind v4:** CSS-first config in `app/assets/tailwind/application.css`. Arbitrary values require `bin/rails tailwindcss:build`

**Design Preferences:**
- Horizontal rules: subtle/low contrast (fog-dark with opacity)
- Chat citations: plain gray superscripts, no link colors
- Chat fonts: 14px homepage widget, 16px /chat page
- Nav links: all same color (earth)
- Avoid boxes/cards, prefer open layouts
- Left-align text (center alignment rare)

## File Locations
| Path | Content |
|------|---------|
| `app/views/` | Views, layouts |
| `app/assets/tailwind/application.css` | Tailwind config |
| `config/routes.rb` | Routes |
| `data_science/` | Project docs (code in `lib/tasks/`, `app/services/`) |
| `MAINTENANCE.md` | Rake tasks, troubleshooting, recovery |

**Seeds:** `seeds:export/import/upload/download`. RAG: `rag:rebuild` (idempotent). ContentChunks NOT exported.

## Architecture Decisions

### X Sync Pipeline
```
Stage 1: FETCH → cache in x_posts
Stage 2: CLASSIFY → 3-state (worthy/not_worthy/unclear), 15 tweets/LLM call
Stage 3: INGEST → ContentSource + thread + quotes + URLs + bundle
Stage 3.5: TRANSCRIBE (optional) → Whisper API
Stage 4: GENERATE → PostWorthinessEvaluator → PostGenerationService
```

**Two Modes:** `x:debug[date]` (backfill, verbose) vs hourly cron `XIngestionJob` (incremental)

**Rake Tasks:**
```bash
x:debug[2026-01-01]           # Full pipeline
x:debug[2026-01-01,2026-01-15] # Date range
skip_fetch=true x:debug[...]   # Use cached XPosts
full_reingest=true x:debug[...] # Delete+recreate (preserves XPosts, S3)
x:cron / x:stats / x:classify / x:reclassify
```

### Recursive Ingestion (v0.11)
- `process_post()` - Entry: bundle creation + thread detection
- `ingest_tasks()` - Content: media, URLs, quotes (no bundle creation)

**Key Behaviors:** Reposts→reposted tweet is bundle root. Quotes→full recursive call. Thread items→`ingest_tasks()` only. URLs→crawled inline.

**State Tracking:** `@processed_tweets`, `@processed_urls`, `@processed_conversations` prevent duplicates.

### Channel Classification (v0.10)
Replaces binary worthiness with channel assignment:
- `channel_id` = real channel → `garrylist_worthy: true`
- `channel_id` = "ignored" → `garrylist_worthy: false`
- `channel_id` = nil + classified_at set → unclear, still ingest

**Scopes:** `XPost.worthy`, `.not_worthy`, `.unclear`, `.should_ingest`, `.with_channel`, `.ignored`

### Concurrent Processing (v0.10)
**Queues:** `high` (user-facing, 3 threads), `low` (background, `LOW_CONCURRENCY` env)

**Fan-out:** XIngestionJob groups by conversation_id → TweetIngestionJob per conversation

**Race safety:** DB unique indexes + `rescue ActiveRecord::RecordNotUnique`

### Error Recovery (v0.11)
**Status Tracking:** `ContentMedia.processing_status`, `ContentSource.crawl_status`, `ContentBundle.completeness_status`

**Fields:** `last_error`, `error_count` (max 3), `last_attempted_at`. Config in `config/constants.yml`

### Rich Chat Embeds (v0.9.1)
- `{{tweet:URL}}` → embedded tweet (60% scale via CSS transform)
- `{{card:URL}}` → link preview card with og:image
- Plain Twitter URLs auto-converted to embeds

### Fly.io Deployment
**Stack:** Fly.io (web+worker), Managed Postgres (external), AWS S3, CloudFront (optional)

```bash
fly scale vm performance-2x --process-group web
fly scale count web=2
fly deploy / fly ssh console / fly logs
```

### Idempotent Re-ingest Principle
**Goal:** Get MORE content, never LOSE, no duplicates.
- Check existence before creating (`url_exists?`, `content_media.exists?`)
- DB unique indexes as safety net
- `rescue ActiveRecord::RecordNotUnique` to find existing

### RAG Sync Warning
Never follow links within content when syncing to RAG (prevents infinite loops). BlogPostRagService extracts plain text only.

## Prompt Evaluation System

```bash
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb              # All evals
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n /category/ # Specific
PROMPT_EVAL=1 EVAL_CACHE=1 bin/rails test ...                      # Cached
```

**Categories:** tool_usage, voice_fidelity, onboarding, disagreement, group_recommendations

**Fixtures:** Never use dev DB. Add to `test/fixtures/content_sources.yml`, run `bin/rails test:generate_chunk_fixtures`

**Parallelization REQUIRED:** Add `parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0)`

## Working Style with Garry

### Communication
- **Just do it** - Don't explain, execute. Garry will interrupt if wrong.
- **No over-confirmation** - Don't ask "should I proceed?"
- **Be direct** - Skip preamble and caveats.

### Git Commits
**Pre-commit checklist (MANDATORY):**
1. Verify work (run tests or user confirmed)
2. Update docs (CLAUDE.md, TODOS.md if relevant)
3. Update VERSION + CHANGELOG together
4. THEN ask "Ready to commit?"

**Versioning (4-digit):** MICRO (trivial), PATCH (~100 LOC), MINOR (major features), MAJOR (milestones)

### Database
- NEVER ad-hoc `rails runner` to modify data - use migrations
- Read-only queries OK (SELECT, .count), no UPDATE/DELETE
- Tests over console experiments

### Planning
- At END of plan, ask "Is this over-engineered?" - give chance to simplify

### Debugging
- **Listen to Garry's hypotheses first** - he knows this codebase
- **Instrument early, theorize late** - add debug logging before reading gem source
- **Check simple stuff first** - config, env vars, typos

## Batch Processing & Long-Running Tasks

**Principles:** Interruptible, Re-runnable, Observable

**Log Format:** `[timestamp] [TaskName] [N/total] (pct%) ETA: Xm Ys - description`

**MANDATORY Rake Task Requirements:**
- Log to `log/<task_name>.log` (tee stdout + stderr)
- Use `file.sync = true` (no buffering)
- Top-level begin/rescue with backtrace
- Print log file path at start

**Graceful Shutdown:** Include `GracefulShutdown`, define `kill_file_name`, check `should_stop?` in loops

**Kill files:** `touch tmp/.kill.ocr` (specific) or `touch tmp/.kill` (global)

| Job | Kill File |
|-----|-----------|
| OCR | `.kill.ocr` |
| Transcriber | `.kill.transcribe` |
| Thread Enricher | `.kill.enricher` |
| Quote Fetcher | `.kill.quotes` |
| URL Crawler | `.kill.crawler` |
| Article Images | `.kill.images` |
| Media Import | `.kill.media_import` |
| Channel Classifier | `.kill.classifier` |

## Testing

**No external API calls** - all stubbed in `test_helper.rb`:
| Service | Stub |
|---------|------|
| X/Twitter | `XApiService.any_instance.stubs(...)` |
| Firecrawl | `FirecrawlService.stubs(:scrape)` |
| Anthropic | `AnthropicAdapter.any_instance.stubs(:chat)` |
| OpenAI | `EmbeddingService.stubs(:embed)` |
| S3 | `:test` service (local disk) |

**Eval tests:** Use `PROMPT_EVAL=1` to bypass stubs for real LLM testing

## Queue Monitoring

```bash
rake queue:status / queue:watch / queue:failures / queue:retry_failed
rake sentry:issues / sentry:issue[ID] / sentry:resolve[ID]
```

**Stuck jobs:** `SolidQueue::ClaimedExecution.where('created_at < ?', 1.hour.ago).destroy_all`

**Web dashboard:** `/jobs` (admin only)

## Known Issues

### Solid Queue queue.yml
**NEVER use comma-separated queue strings.** Workers silently poll for literal `"high,default"` queue.

```yaml
# BAD - silent failure
workers:
  - queues: "high,default"

# GOOD - proper YAML array
workers:
  - queues:
      - high
      - default
```

### Bash
- Don't mix `&&` with `| head` or `| tail`
- Use command flags instead of pipes (`git log -n 10` not `git log | head`)
