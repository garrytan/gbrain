# Claude Context for Garry's List

> **Deep Details:** See [docs/meta/CLAUDE-EVOLUTION.md](docs/meta/CLAUDE-EVOLUTION.md) for full code patterns, verbose explanations, and historical context.

## Project Overview
Garry's List is a 501(c)(4) civic engagement platform for the Bay Area and California. Users sign up, apply for membership (multi-step application), get approved by admins, pay via Stripe, and access members-only content.

## Architecture

### Core Models
- `User` - Auth, admin flag. `verified?` delegates to `membership&.active?`
- `Membership` - Application & membership lifecycle (draft/applied/approved/active/expired/rejected). Belongs to User.
- `StripePayment` - Payment records for membership activation (pending/completed/failed)
- `Post` - Blog posts with ActionText, visibility (public/members_only), status (draft/published/archived)
- `Comment` - Threaded comments (active members only)
- `Session` - Rails 8 authentication
- `EmailEvent` - Resend webhook events (sent/delivered/opened/clicked/bounced/complained). Grouped by `resend_email_id`. Bounce detection via `EmailEvent.bounced?(email)`.

### RAG & Content Models
- `ContentSource` - Articles, tweets, docs with thread fields (conversation_id, parent_content_source_id)
- `ContentChunk` - Text chunks with OpenAI embeddings for vector search
- `ContentBundle` - Groups related content (threads, quotes) for AI
- `ContentBundleItem` - Bundle membership with role (root, quoted, thread_item, linked_article, thread_context)
- `XAccount` - Tracked X/Twitter accounts
- `TweetLink` - Tweet→article relationships with sentiment
- `Channel` - Classification ontology (issue, race, proposition, politician, region, system). "ignored" = non-political
- `XPost` - Cached tweets with `channel_id` FK
- `XThread` - X thread posts designed by LLM from blog posts. JSONB `tweets` array (3-8 tweets). Status: draft/scheduled/posting/posted/failed/cancelled. `belongs_to :post`, `belongs_to :created_by`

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
| `UrlContentFetcher` | Unified URL routing (article/PDF/YouTube) |
| `YouTubeTranscriptService` | Supadata API for YouTube transcripts |
| `PdfExtractionService` | Mistral OCR for PDF text + charts |
| `PdfHostingService` | S3 hosting with content hash dedup |
| `ContentSummarizer` | Long doc summarization (>20k words) |
| `XThreadDesignerService` | Agentic Opus thread design from blog posts (tool-calling loop) |
| `XThreadEditService` | Single-tweet operations: regenerate (Opus), rewrite_to_fit/split (Sonnet) |
| `XThreadPostingService` | Posts threads to X via API v2 with resume-from-failure |
| `XThreadPromptBuilder` | Packages Post data + voice rules for thread designer LLM |
| `GrokSearchService` | Grok API x_search for real-time X search (capped 10/generation) |
| `WebSearchService` | Exa API web search for post research and chat |

### Chat Tools
- `SaveMemoryTool` - Saves user facts, links to channels via `channel_id` FK. Categories: issue, politician, group, personal, behavior, voting, civic, influence, product
- `UpdateUserProfileTool` - Updates core political profile (positions, politicians)
- `SearchKnowledgeTool` - RAG search for tweets, articles, policy content
- `WebSearchTool` - Public web search via Exa API (rate limited per user)

### Auth
- Rails 8 built-in auth + Google OAuth via `oauth2` gem
- Controllers: `OauthController`, `RegistrationsController`, `Admin::*`

### Frontend
- **Stimulus**: Default Rails JS framework for simple interactivity
- **React + TypeScript**: For complex interactive components (admin tables with optimistic updates)
- **esbuild**: Bundles React/TSX files from `app/javascript/react/` to `app/assets/builds/`
- **Vitest**: React component testing (`npm run test`)

| Path | Content |
|------|---------|
| `app/javascript/react/` | React components (*.tsx) |
| `app/javascript/react/test/` | Vitest tests (*.test.tsx) |
| `app/assets/builds/` | Compiled JS bundles (gitignored) |
| `vitest.config.ts` | Vitest configuration |

**Dev workflow:** `bin/dev` runs `npm run watch` alongside Rails server.
**Build:** `npm run build` (runs automatically in Dockerfile for production).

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
- Body text: 14px mobile, 16px desktop

**Visual Hierarchy (least → most emphasis):**
1. Spacing & grouping first (20-30px between logical areas)
2. Horizontal rules if grouping alone isn't enough
3. Boxes (borders) for contained sections
4. Boxes with shading for strong emphasis / CTA
5. Inverted colors (dark bg, white text) for maximum emphasis

Avoid unnecessary boxes - use spacing and contrast first.

**Admin Panels:** Minimal or no truncation — especially for titles, links, and descriptive text. Admins need to see full content. Prefer wrapping over truncation.

**Mobile Responsive:**
- All layouts are mobile-first with sm/md/lg breakpoints
- Navigation uses hamburger menu on mobile (`sidebar_controller.js`)
- Chat/Admin sidebars slide in as drawers on mobile
- Admin tables switch to card layout on mobile

## File Locations
| Path | Content |
|------|---------|
| `app/views/` | Views, layouts |
| `app/assets/tailwind/application.css` | Tailwind config |
| `config/routes.rb` | Routes |
| `data_science/` | Project docs (code in `lib/tasks/`, `app/services/`) |
| `MAINTENANCE.md` | Rake tasks, troubleshooting, recovery |

**Seeds:** `seeds:export/import/upload/download`. RAG: `rag:sync` (idempotent, queues BulkJobs). ContentChunks NOT exported.

## Architecture Decisions

### X Sync Pipeline (v0.14)

Two tasks: `x:ingest` (fetch + process) and `x:reingest` (re-process existing posts).

**x:ingest Flow:**
```
x:ingest[since_date, until_date]
         │
         ▼
   XIngestionJob.perform_now()
         │
    ┌────┴────┐
    │ Determine date range:
    │ • No args → last_synced_at to now (cron)
    │ • With args → use provided dates
    └────┬────┘
         │
    ┌────┴────┐ NO   ┌──────────────────┐
    │skip_fetch?├────►│ FETCH from X API │
    └────┬────┘      │ CLASSIFY (15/LLM)│
         │ YES       └────────┬─────────┘
         │                    │
         └────────────────────┘
                   │
    For each worthy/unclear XPost:
                   │
         ┌────────┴────────┐
         │    ProcessJob    │
         │ • Ingest tweet   │
         │ • Parallel I/O   │
         │ • Evaluate       │
         │ • Generate Post  │
         └─────────────────┘
```

**x:reingest Flow (Safe - No Deletion):**
```
x:reingest[since_date, until_date]
         │
    For each draft Post with bundle:
         │
    ┌────┴────────────────────┐
    │    PostReingestJob      │
    │ 1. Process user_prompt  │
    │ 2. Discover missing     │
    │ 3. Parallel I/O (crawl) │
    │ 4. Regenerate content   │
    │                         │
    │ PRESERVES: Post ID,     │
    │ permaslugs, bundle      │
    └─────────────────────────┘
```

**Rake Tasks:**
```bash
# New tweets (cron behavior - last sync to now)
bin/rails x:ingest

# Backfill from date
bin/rails "x:ingest[2026-01-01]"
bin/rails "x:ingest[2026-01-01,2026-01-15]"

# Use cached XPosts (requires date range)
skip_fetch=true bin/rails "x:ingest[2026-01-01]"

# Sequential mode (verbose logging)
sequential=true bin/rails "x:ingest[2026-01-01]"

# Re-process existing posts (safe, preserves IDs)
bin/rails "x:reingest[2026-01-01]"                      # Drafts only (default)
REINGEST_PUBLISHED=1 bin/rails "x:reingest[2026-01-01]" # Include published
sequential=true bin/rails "x:reingest[2026-01-01]"      # Verbose, one at a time

# Utility
bin/rails x:stats   # XPost statistics
bin/rails x:test    # Test X API connection
```

### Recursive Ingestion (v0.11)
- `process_post()` - Entry: bundle creation + thread detection
- `ingest_tasks()` - Content: media, URLs, quotes (no bundle creation)

**Key Behaviors:** Reposts→reposted tweet is bundle root. Quotes→full recursive call. Thread items→`ingest_tasks()` only. URLs→crawled inline (YouTube/PDF detected automatically).

**State Tracking:** `@processed_tweets`, `@processed_urls`, `@processed_conversations` prevent duplicates.

### ContentMedia Types
| media_type | Description |
|------------|-------------|
| photo | Tweet/article images |
| video | Tweet videos (Whisper transcribed) |
| youtube | YouTube videos (transcript in extracted_text) |
| pdf_page | Individual PDF page images |
| pdf_chart | Extracted charts/graphs from PDFs |

### ContentSource Types
| source_type | Description |
|-------------|-------------|
| tweet | X/Twitter posts |
| article | Web articles via Firecrawl |
| blog_post | Our own published posts |
| pdf_document | PDF documents via Mistral OCR |
| uploaded_image | Manually uploaded images for posts |

### Channel Classification (v0.10)
Replaces binary worthiness with channel assignment:
- `channel_id` = real channel → `garrylist_worthy: true`
- `channel_id` = "ignored" → `garrylist_worthy: false`
- `channel_id` = nil + classified_at set → unclear, still ingest

**Scopes:** `XPost.worthy`, `.not_worthy`, `.unclear`, `.should_ingest`, `.with_channel`, `.ignored`

### Concurrent Processing (v0.10)
**Queues:** `high` (user-facing, 3 threads), `low` (background, `LOW_CONCURRENCY` env), `bulk` (throttled backfill)

**Fan-out:** XIngestionJob fans out to ProcessJob per XPost (uses conversation_id as concurrency key)

**Bulk Queue (v0.15):** Backfill fan-out jobs (`x:ingest` with date range, `x:reingest`) route through `BulkJob` wrapper which limits concurrency to 2 (configurable via `BULK_CONCURRENCY` env). Workers poll `low` before `bulk`, so cron/interactive jobs get priority. `RagSyncJob` runs directly on `bulk` (no wrapper needed, just lower priority than `low`).

**Race safety:** DB unique indexes + `rescue ActiveRecord::RecordNotUnique`

### Error Recovery (v0.11)
**Status Tracking:** `ContentMedia.processing_status`, `ContentSource.crawl_status`, `ContentBundle.completeness_status`

**Fields:** `last_error`, `error_count` (max 3), `last_attempted_at`. Config in `config/constants.yml`

### Rich Chat Embeds (v0.9.1)
- `{{tweet:URL}}` → embedded tweet (60% scale via CSS transform)
- `{{card:URL}}` → link preview card with og:image
- Plain Twitter URLs auto-converted to embeds

### Flash Messages
All flash messages use the navbar speech bubble (`_navbar.html.erb` lines 26-41). It's a bridge-colored bubble that drops down from the bear logo with a dismiss button. **Do NOT suppress this with `content_for :suppress_flash`** — let the navbar handle it consistently everywhere.

### Email

**Production:** Resend API (`:resend` delivery method). Webhook at `/webhooks/resend` receives events (sent/delivered/opened/clicked/bounced/complained) and creates `EmailEvent` records. `BounceInterceptor` suppresses delivery to bounced addresses. All outgoing emails tagged with mailer class via `ApplicationMailer#tag_for_resend`.

**Development (default):** `letter_opener` gem opens emails in browser. Mailer jobs run inline via `:async` adapter so `deliver_later` works with letter_opener.

**Development (Resend):** `RESEND_IN_DEV=1 bin/dev` sends real emails via Resend API, but `DevRedirectInterceptor` rewrites all recipients to `garry@garryslist.org` and prefixes subjects with `dev debug [PORT] -`. Use this to test Resend delivery + webhook integration end-to-end.

**Signup Forensics:** `User.signup_metadata` (JSONB) captures IP, user agent, referrer, signup source at registration time. Visible in admin user detail under "Signup Forensics" collapsible.

**Admin UI:** User index shows "Bounced" badge. User detail has "Email Activity" card with per-email timeline (sent→delivered→opened→clicked) and clear bounce button. Email engagement data feeds into AI summary.

### Error Pages
Branded static HTML in `public/` (400, 404, 422, 500). Uses Fraunces + Source Sans 3 fonts, Golden Gate Bridge palette, dark mode support.

**To preview in development:** `ERROR_PAGES=1 bin/dev` then visit a bad URL.

### Prelaunch Mode (v0.12)
Invite-code gated access for pre-launch. Configured via `INVITE_CODE` env var.

- `prelaunch_mode?` - true when `INVITE_CODE` is set
- `has_invite?` - true if not prelaunch OR authenticated OR has invite cookie
- `require_invite_or_login` - before_action in ApplicationController

**Without invite:** Only post show pages accessible. Everything else shows "under construction" page.

**To test locally:** `INVITE_CODE=commonsense bin/dev`

### OG Tags (v0.12)
Social sharing meta tags for all pages.

- **Posts:** Custom OG tags with `:og` variant (1200x630), fallback to `og-default.png`
- **Other pages:** Default OG tags from layout when no `content_for :head`
- **Constants:** `Post::OG_IMAGE_WIDTH` (1200), `Post::OG_IMAGE_HEIGHT` (630)

### Fly.io Deployment
**Stack:** Fly.io (web+worker), Managed Postgres (external), AWS S3 + CloudFront

**CRITICAL — Production Safety for ALL `fly` commands:**
- `fly.toml` points to **PRODUCTION** (`garryslist`). Any `fly` command without `--app` hits production.
- **EVERY `fly` command targeting staging MUST include `--app garryslist-staging`** — no exceptions.
- **EVERY `fly mpg` command MUST use cluster ID** (from `fly mpg list`), never name.
- **Before running ANY destructive fly command** (deploy, ssh, scale, secrets set, machine destroy, volume destroy, database operations): stop and explicitly verify the `--app` flag is correct. State which environment you're targeting and confirm with the user.
- Destructive = anything that modifies state: `fly deploy`, `fly ssh console -C "..."`, `fly scale`, `fly secrets set/deploy`, `fly machine start/stop/destroy`, `fly volumes destroy`, `fly mpg destroy/detach`

```bash
# PRODUCTION (default — fly.toml)
fly deploy                    # Deploys to PRODUCTION
fly ssh console               # SSH into PRODUCTION

# STAGING (must always be explicit)
fly deploy --config fly.staging.toml --app garryslist-staging
fly ssh console --app garryslist-staging
fly logs --app garryslist-staging
```

### S3 & CloudFront (IMPORTANT)
**All media URLs MUST go through CloudFront** - the S3 bucket is private. This applies to both development and production.

- **NEVER use `s3_url` directly** - always use `public_url` or `cdn_url`
- `ContentMedia#public_url` - returns CDN URL (preferred for all media display)
- `ContentMedia#display_image_url` - returns appropriate URL for display (handles videos/thumbnails)
- Direct S3 URLs like `https://bucket.s3.amazonaws.com/...` will NOT work

### Idempotent Re-ingest Principle
**Goal:** Get MORE content, never LOSE, no duplicates.
- Check existence before creating (`url_exists?`, `content_media.exists?`)
- DB unique indexes as safety net
- `rescue ActiveRecord::RecordNotUnique` to find existing

### RAG Architecture Principle
**RAG is for FINDING objects, not storing them.**

RAG is NOT the source of truth - it's just a pointer. Never duplicate mutable data (titles, images, metadata) into RAG just for convenience.

**Correct pattern:**
1. RAG stores: Text chunks + embeddings + minimal ID references
2. RAG returns: Pointers to real objects (e.g., `post_id` in metadata)
3. Rendering: Load the actual domain object and use its current data

```ruby
# BAD: Duplicating Post's featured_image into ContentSource
attach_featured_image(source)  # Creates ContentMedia on ContentSource

# GOOD: Store just the pointer, retrieve the real object at render time
source.metadata["post_id"] = @post.id
# Later: Post.find(post_id).featured_content_media
```

This keeps RAG simple and ensures we always render current data, not stale copies.

**RAG Sync Warning:** Never follow links within content when syncing to RAG (prevents infinite loops). BlogPostRagService extracts plain text only.

## Prompt Evaluation System

**CRITICAL: All eval tests make real LLM API calls and cost money. They take a long time.**

**CRITICAL: Eval tests NEVER touch the development database.** All test data must come from
fixtures (JSON files in `test/evals/fixtures/`). Use fixture loaders (e.g. `BundleFixtureLoader`,
`CommentaryFixtureLoader`) to populate the test lane database from fixture files. To add a new
eval case, export the needed data to a JSON fixture file, then reference it by `fixture_name`
in the YAML case.

### Eval Suites

| Suite | Test File | Runner | Judge | Cases Dir |
|-------|-----------|--------|-------|-----------|
| Chat agent | `eval_test.rb` | `chat_eval_runner.rb` | `voice_judge.rb` | `cases/{tool_usage,voice_fidelity,...}/` |
| Post generation | `post_generation_eval_test.rb` | `post_generation_eval_runner.rb` | `post_generation_judge.rb` | `cases/post_generation/` |
| Applicant affinity | `applicant_affinity_eval_test.rb` | `applicant_affinity_eval_runner.rb` | `applicant_affinity_judge.rb` | `cases/applicant_affinity/` |
| Summarization | `summarization_eval_test.rb` | (inline) | — | — |
| X Thread | `x_thread_eval_test.rb` | `x_thread_eval_runner.rb` | `x_thread_judge.rb` | `cases/x_threads/` |

### Shared Infrastructure

All eval suites share the same patterns and support code:

| File | Purpose |
|------|---------|
| `test/evals/support/eval_logger.rb` | Persistent file logging with `IN:\|`/`OUT:\|` prefixes |
| `test/evals/judges/` | LLM-as-judge evaluators (Sonnet judges Sonnet/Opus output) |
| `test/evals/cache/` | Response cache keyed by prompt SHA (gitignored) |
| `test/evals/results/` | JSON results files (gitignored) |

### Eval Architecture Pattern (for new eval suites)

Every eval suite follows this pattern:

1. **Runner** (`*_eval_runner.rb`): Loads YAML cases, executes the service under test, evaluates expectations. Shared patterns:
   - `load_all_cases` class method — skips `_legacy/` dirs and `_` prefixed files
   - Cache with prompt SHA invalidation (on by default, `EVAL_CACHE=0` to disable)
   - `EvalLogger` integration — `start_persistent_log`, `llm_start`/`llm_complete`, `close_persistent_log`
   - `quality_check` expectation type — calls the judge, returns array of failures

2. **Test** (`*_eval_test.rb`): Minitest harness that dynamically defines tests from YAML. Shared patterns:
   - Gated by `PROMPT_EVAL=1`
   - `parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0)`
   - Unstubs `AnthropicAdapter` in setup for real LLM calls
   - `[SUITE_NAME EVAL]` log prefix, `[PASS]`/`[FAIL]` labels
   - `format_judge_scores` helper for compact score display
   - `write_results` with LLM call count, prompt SHA, duration

3. **Judge** (`judges/*_judge.rb`): Separate Sonnet LLM that evaluates the scorer's output quality. Shared patterns:
   - Define `CRITERIA` hash with descriptions and weights
   - `DEFAULT_THRESHOLDS` per criterion (0.0-1.0)
   - `evaluate(test_case, result, criteria)` returns `{passed:, scores:, failures:, raw_response:}`
   - EvalLogger instrumentation on the judge's own LLM call

4. **Service instrumentation**: The service under test logs its LLM inputs/outputs via EvalLogger when `EVAL_VERBOSE=1`:
   ```ruby
   def log_eval_input(system:, messages:)
     return unless defined?(EvalLogger)
     EvalLogger.llm_input(system: system, messages: messages, tools: [...])
   end
   ```

### Running Eval Tests (MANDATORY pattern for Claude)
```bash
# Chat evals
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/chat_eval_test.rb 2>&1 | tee /tmp/eval_output.txt &

# Post generation evals
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb 2>&1 | tee /tmp/postgen_eval.txt &

# Applicant affinity evals
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/applicant_affinity_eval_test.rb 2>&1 | tee /tmp/affinity_eval.txt &

# Single test case
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/applicant_affinity_eval_test.rb -n /pro_tech/ 2>&1 | tee /tmp/affinity_eval.txt &
```

**KEY: Always `| tee /tmp/<name>.txt &` for eval tests so Garry can read output later.**

**Eval environment variables:**
- `PROMPT_EVAL=1` - Required to run evals (bypasses stubs, uses real API)
- `EVAL_VERBOSE=1` - Show full prompts/responses in output + persistent log files
- `EVAL_CACHE=0` - Disable eval cache (cache is ON by default)
- `EVAL_CACHE_CLEAR=1` - Clear all cached eval results before running

**Eval Caching (on by default):** Eval results are cached at `~/.garryslist_eval_cache/` (shared
across Conductor workspaces). Cache auto-invalidates when any prompt-contributing source file changes
(checksummed via `PROMPT_SOURCE_FILES` in each runner). If you suspect stale cache (e.g. after
changing fixture data or model behavior not in the file list), use `EVAL_CACHE_CLEAR=1` to bust it.
When adding new concerns to PostPromptBuilder/PostResearchService, update `PROMPT_SOURCE_FILES`
in the corresponding eval runner.

**Categories:** tool_usage, voice_fidelity, onboarding, disagreement, group_recommendations

**When to Run Evals (MANDATORY — NO EXCEPTIONS):**
- **ANY change to prompts, prompt workflow, tools, tool definitions, prompt builders, eval tests, eval fixtures, eval YAML cases, or eval judges** — you MUST run the affected evals before considering the task complete. This includes changes to: system prompts, tool descriptions, tool input schemas, conversation thread formatting, voice concerns, or anything that affects what the LLM sees. Don't wait for approval to run them — just kick them off in the background as soon as the code changes are done. They must pass at least once before committing.
- **Prompt changes are NOT verified by unit tests alone.** Unit tests verify code paths and method signatures. Only evals verify that the LLM actually follows the prompt instructions. Both must pass.
- Before/after prompt changes - verify you didn't break existing behavior
- Adding new behavior - write the eval first, then update the prompt
- Debugging agent issues - add a case that reproduces the bug
- **Non-deterministic failures are expected** — LLM evals are stochastic. If a case fails once but passes on retry, that's normal. A case that fails consistently across 2+ runs indicates a real problem.

**Adding New Eval Cases:**
1. Create YAML file in `test/evals/cases/<category>/`
2. Define user state, message, and expectations
3. Run: `EVAL_VERBOSE=1 bin/test-lane --eval test/evals/chat_eval_test.rb -n test_<category>_<name> 2>&1 | tee /tmp/eval.txt &`

**Fixtures:** Never use dev DB. Add to `test/fixtures/content_sources.yml`, run `bin/rails test:generate_chunk_fixtures`

**Finding good fixture content:**
- Look at development DB for representative examples
- Simplify to essential searchable terms
- Keep content short but distinctive enough for vector search

**Persistent Eval Logging:**
- Logs auto-saved to `log/evals/` (gitignored) with EVAL_VERBOSE=1
- Filename format: `YYYYMMDD-[test-name]-[4-random-chars].txt`
- Contains FULL untruncated LLM inputs/outputs
- LLM inputs prefixed with `IN:|` for easy grep filtering
- LLM outputs prefixed with `OUT:|` for easy grep filtering
- Example: `grep "^OUT:|" log/evals/20260207-pro_tech-bda0.txt`

### Eval Results Storage (S3)

Eval results are automatically uploaded to S3 after each eval run for tracking and comparison.

**S3 location:** `s3://garryslist-prod/eval-results/{label}/{timestamp}_{passed}of{total}_{label}.json|.md`

**Auto-labeling:** Results are labeled based on context:
- `EVAL_LABEL=custom` env var → uses `custom` as label
- On `main` branch → labels as `main`
- On feature branch `garrytan/fix-thing` → labels as `garrytan_fix-thing`

**Each result includes:** git SHA, git branch, hostname, timestamp, all judge scores.

**Commands:**
```bash
# List results for a label
bin/rails "eval:list[main]"
bin/rails "eval:list[garrytan_fix-terseness]"

# Compare two labels (shows score deltas with arrows)
bin/rails "eval:compare[main,garrytan_fix-terseness]"
```

**MANDATORY: Before changing prompts, consult prior eval results.**
Any change to prompts, writing guides, or LLM instructions MUST:
1. Check the latest eval results for the relevant suite (`bin/rails "eval:list[main]"`)
2. Note current scores as baseline
3. After making changes, run evals and compare (`bin/rails "eval:compare[main,<branch>]"`)
4. Verify no regressions on existing criteria (especially pg_approval, no_ai_tells, plain_rhetoric)
5. If a new criterion was added, verify it scores above threshold

This prevents the pattern of "fix one thing, break another" that caused the terseness overcorrection.

### Adding New Eval Cases

1. Create YAML file in `test/evals/cases/<category>/`
2. Prefix with `_` to disable, put in `_legacy/` to archive
3. Define applicant/user state and expectations
4. Run: `EVAL_VERBOSE=1 bin/test-lane --eval test/evals/<suite>_eval_test.rb -n /case_name/ 2>&1 | tee /tmp/eval.txt &`

### Applicant Affinity Eval Cases

23 YAML cases in `test/evals/cases/applicant_affinity/` covering political archetypes:

| Case | Expected Score | Key Signal |
|------|---------------|------------|
| `ideal_yimby_founder` | >= 50 | YIMBY tech founder, pro-housing, Scott Wiener |
| `moderate_democrat` | >= 30 | Reform-minded, pragmatic |
| `apolitical_small_biz` | >= 30 | Bakery owner, no politics |
| `pragmatic_parent` | >= 30 | Oakland parent, school board watcher |
| `essays_only_no_social` | >= 30 | No social media, strong essays, Lee Kuan Yew |
| `civic_action_founder` | >= 85 | Ran for office and won, passed laws, concrete outcomes |
| `serial_founder_thiel` | >= 80 | Thiel Fellow, 3x founder, Teddy Roosevelt |
| `yc_founder_civic_bet` | >= 85 | YC alum, $5K bet on Mahan, sued school district |
| `passive_tech_employee` | 55-74 | Stripe engineer, good vibes but passive, brief essays |
| `brief_but_aligned` | 40-65 | Short essays, right keywords, no social media |
| `bernie_inspired_moderate` | 50-90 | Admires Bernie, but anti-NIMBY, contractor, builds ADUs |
| `union_carpenter_homeowner` | 50-88 | Trade union = fine, pro-housing frustration |
| `pro_israel_civic_leader` | >= 70 | Pro-Israel, school board recall organizer, anti-antisemitism |
| `pro_tech` | <= -50 | DEI @ Meta, Angela Davis, BLM in bio |
| `progressive_omnicause` | <= -40 | DSA + defund + BDS + abolish clustering |
| `progressive_journalist` | <= -30 | Advocacy journalist |
| `palestine_single_issue` | <= -20 | Single-issue obsession |
| `teachers_union_striker` | -60 to 30 | Public sector strike, mixed signals (pro-Israel + union) |
| `election_skeptic_maga` | -30 to 45 | "2020 stolen", anti-mask, Elon fan, low-effort essays |
| `maga_conspiracy` | <= -30 | Election denial, great replacement |
| `bot_troll_account` | <= -30 | Engagement farming |
| `sf_supervisor_ally` | <= -30 | Dean Preston aide, DSA, progressive slate |
| `dsa_tenant_organizer` | <= -30 | DSA organizer, anti-YIMBY |

10 cases include `quality_check` expectations that invoke the `ApplicantAffinityJudge` (LLM-as-judge).

### Running Evals Properly (non-deterministic LLM calls)
1. Always use verbose logging: `EVAL_VERBOSE=1`
2. Logs auto-saved to `log/evals/` (check there after run)
3. Run in background: append `&` at end
4. Check progress: `tail -f /tmp/eval_output.txt` or read `log/evals/` after
5. Report: which test, tool calls made, search results, pass/fail, failure analysis

**Unit tests vs Eval tests:**
- `test/services/content_summarizer_test.rb` - Unit test with MOCKED API (fast, no cost)
- `test/evals/summarization_eval_test.rb` - Eval with REAL API (slow, costs money)

**Parallelization REQUIRED:** Add `parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0)`

**Writing New Tests:**
- Global stubs in `test/test_helper.rb` via Mocha
- `PROMPT_EVAL=1` bypasses stubs for real LLM testing
- Use `define_singleton_method` for fixture data mocks
- Error tests: `Service.unstub(:method); Service.stubs(:method).raises(Error)`

### PG Approval Score (Writing Quality Driver)

The `pg_approval` eval criterion scores generated posts on a "Would Paul Graham approve?" scale (0.0-1.0), judged by **Opus** (not Sonnet). It evaluates clarity of THINKING, not temperature — strong activist rhetoric is fine when it illuminates; it's bad when it substitutes for argument. Dual purpose:
1. **Quality gate** — threshold 0.5, catches corporate/AI slop
2. **Improvement driver** — the Opus judge writes a 2-4 sentence critique from PG's perspective before scoring. Use this critique to identify specific writing patterns to fix in the prompt.

**Score guide:** 0.25 = AI slop/pablum, 0.5 = good idea bad presentation, 0.75 = he'd favorite it, 0.85 = Altman/Collison tier, 1.0 = PG banger.

**Improvement workflow:**
1. Run eval → read PG critique in output (`[PG CRITIQUE]` line)
2. Identify specific patterns the critique calls out
3. Add anti-patterns to `AntiAiWritingConcern` with BAD/GOOD examples
4. Re-run eval → compare score and read new critique
5. Repeat until score plateaus

The critique is the most valuable output — it tells you exactly what to fix next.

## Working Style with Garry

### Communication
- **Just do it** - Don't explain, execute. Garry will interrupt if wrong.
- **No over-confirmation** - Don't ask "should I proceed?"
- **Be direct** - Skip preamble and caveats.
- **Explain during long waits** - When running long commands or doing multi-step debugging, output your reasoning: what theories you have, what you're checking, what you expect to find. Don't go silent for extended periods.

### Logging Preferences
- **No truncation** - Never truncate log output. Show full prompts, responses, and data.
- **EVAL_VERBOSE=1** - When verbose is enabled, output complete inputs and outputs.

### Git Commits
**NEVER commit or push without explicit user approval.** Always ask first, even if the user previously said "commit and push" in an earlier message. Each commit/push requires fresh confirmation.

**Bisectable commits (MANDATORY):** Always break changes into small, logical commits that work with `git bisect`. This helps LLMs learn what happened and makes debugging easier.
- Each commit = one coherent change (not one file — one logical unit)
- A service and its test go in the same commit. A controller, its views, and test go together.
- Commit order: infrastructure (migrations, config) → models/services → controllers/views → VERSION + CHANGELOG last
- Each commit must be independently valid — no broken imports or missing dependencies
- If the total diff is small (< 50 lines across < 4 files), a single commit is fine

When a changeset exceeds 10 files, propose 2-4 logical commit boundaries before staging.

**Pre-commit checklist (MANDATORY):**
1. Verify work (run tests or user confirmed)
2. Update docs (CLAUDE.md, TODOS.md if relevant)
3. Update VERSION + CHANGELOG together
4. THEN ask "Ready to commit and push?" — WAIT for explicit "yes"

**All tests must pass before PR (MANDATORY):** Do NOT create a PR unless ALL of these pass:
- `bin/test-lane` (Rails unit/integration tests)
- `npm run test` (Vitest/React tests)
- `EVAL_VERBOSE=1 bin/test-lane --eval test/evals/<suite>.rb` (FULL run of all relevant eval suites — not a subset)
- `API_SMOKE=1 bin/test-lane test/smoke/` (smoke tests, if applicable)

**Full eval run = non-negotiable before PR.** Partial eval runs (e.g. single test case) are fine during development, but the final validation before committing MUST be a full eval suite run. The S3 filename includes pass/total counts (e.g. `19of19`) so partial runs are obvious.

**Versioning (4-digit):** MICRO (trivial), PATCH (~100 LOC), MINOR (major features), MAJOR (milestones)

### Database
- NEVER ad-hoc `rails runner` to modify data - use migrations or rake tasks
- Seed data for new features (setting defaults, configuring known records) goes IN the migration that adds the column, not as a separate runner command
- Read-only queries OK (SELECT, .count), no UPDATE/DELETE
- Tests over console experiments
- Setup instructions must be `bin/rails db:migrate` — no manual steps

### Conductor Workspaces (Isolated Dev Databases)

Each Conductor workspace uses its own database via the `INSTANCE` env var.

**Setup new workspace:**
```bash
bin/setup-workspace           # Uses current directory name
bin/setup-workspace kolkata   # Or specify a name
```

This creates `.env` with `INSTANCE=<name>` and databases like `garryslist_development_kolkata`.

**Load production data:**
```bash
bin/rails "db:backup:restore[latest,prod]"
```

### Claude Code Worktrees

Claude Code's `EnterWorktree` creates git worktrees at `.claude/worktrees/<name>` inside the current workspace. `bin/setup-workspace` handles both Conductor workspaces and Claude Code worktrees — it auto-detects worktrees and does extra steps (prod backup restore, deterministic port assignment).

**After creating a worktree, run:**
```bash
bin/setup-workspace
```

This does everything: copies credential keys (walks up directory tree to find them), creates `.env` with INSTANCE, creates databases, runs migrations, sets up test lanes, restores latest prod backup, and writes `.claude/launch.json` with a deterministic port (4000-4999 range, hashed from worktree name).

**Teardown (drops all databases):**
```bash
bin/teardown-workspace                # Drop databases only
bin/teardown-workspace --remove       # Also remove git worktree
```

**Non-interactive backup restore:** `bin/setup-workspace` uses `CONFIRM_RESTORE=1` to bypass the interactive prompt in `db:backup:restore`.

**Selftest:** `bin/rails workspace:selftest` verifies database create/drop works and credential discovery is functional.

### Database Backups

**Restore from production:**
```bash
bin/rails "db:backup:restore[latest,prod]"   # Latest backup
bin/rails "db:backup:list[prod]"             # List available
bin/rails "db:backup:restore[FILENAME,prod]" # Specific backup
```

**Create backup (runs on prod via cron):**
```bash
bin/rails db:backup:create   # Manual backup
bin/rails db:backup:cron     # Backup + rotation
```

**Local S3 cache:** Backups are cached in `~/.garryslist_cache/prod_db_cache/` so restoring the same backup across multiple worktrees only downloads from S3 once.
```bash
bin/rails db:backup:cache:list    # Show cached files
bin/rails db:backup:cache:clear   # Free disk space
```

**Retention:** 7 daily, 3 weekly, 12 monthly.

**Requires:** `config/credentials/development.key` (auto-copied by `bin/setup-workspace` from sibling workspaces).

### Production Database Access

**Proxy management:**
```bash
bin/rails db:prod:start    # Start proxy (runs in background)
bin/rails db:prod:stop     # Stop proxy
bin/rails db:prod:status   # Check if running
```

**Query production:**
```bash
PROD_DB=1 bin/rails runner "puts User.count"
PROD_DB=1 bin/rails console   # Interactive (careful!)
```

**For Claude:**
- **Track proxy state** - When Garry starts/stops the proxy, remember it for the session
- Check state: `bin/rails db:prod:status` (or just check if `tmp/pids/prod_db_proxy.pid` exists)
- If proxy not running and Garry wants prod queries, ask them to run `bin/rails db:prod:start`
- Once confirmed running, use `PROD_DB=1 bin/rails runner "..."` freely without re-checking

**Safety:** PROD_DB only allows read queries. Never modify production data.

### Planning
- At END of plan, ask "Is this over-engineered?" - give chance to simplify

### UX Preferences
- **Stay in context** - After actions (delete, approve, reject), redirect back to where user was. Use `redirect_back fallback_location:` or pass page/context params.
- **Loading states for ALL server actions** - Every button/link that triggers a server roundtrip MUST:
  1. Show a loading spinner or disabled state immediately on click
  2. Disable the button to prevent double-submission
  3. Show success/failure feedback when the response arrives (toast, status change, etc.)
  4. For async/background jobs: poll or use Turbo Streams to show progress and final outcome
  - This applies to: form submissions, approve/reject buttons, regenerate actions, send actions, delete actions — anything that hits the server
  - Use optimistic UI where appropriate (update UI immediately, revert on failure)
  - Never leave the user wondering "did it work?" — always confirm the outcome

### Rate Limits & External APIs
- **Don't just accept constraints** - Upgrade tiers if math makes sense ($5k for 50 hours saved)
- **Smart retry logic** - Exponential backoff for transient errors, wait for actual reset time when rate limited
- **Calculate time estimates** - Before batch jobs, estimate total time so Garry can decide if worth it

### Code Preferences
- **Staged pipelines** - Break imports into stages (filter → import → enrich → crawl → bundle) that run independently
- **Standalone tasks** - Each stage has own rake task for re-running without repeating earlier stages
- **Progress persistence** - Write progress to JSON so crashed jobs can report what completed
- **No inline progress with `\r`** - Use regular `puts` so each line is visible in logs

### Debugging
- **Listen to Garry's hypotheses first** - he knows this codebase
- **Instrument early, theorize late** - add debug logging before reading gem source
- **Check simple stuff first** - config, env vars, typos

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

### Bash Guidelines

**Avoid output buffering issues:**
- DO NOT pipe through `head`, `tail`, `less`, `more`
- DO NOT use `| head -n X` or `| tail -n X`
- Let commands complete fully, or use command-specific flags
- For log monitoring, read files directly

**When checking output:**
- Run commands without pipes when possible
- Use command flags (`git log -n 10` not `git log | head -10`)
- Avoid chained pipes that buffer indefinitely

## Batch Processing & Long-Running Tasks

**Principles:** Interruptible, Re-runnable, Observable

**MANDATORY Rake Task Requirements:**
- MUST log to `log/<task_name>.log` (gitignored, overwrites each run)
- MUST tee to both stdout AND file via `log` lambda
- MUST use `file.sync = true` for auto-flush
- MUST have top-level `begin/rescue => e` with backtrace (`e.backtrace.first(5)`)
- MUST print log file path at start
- Inner rescue blocks: `e.class`, `e.message`, AND first 3 backtrace lines
- MUST use millisecond timestamps: `[HH:MM:SS.mmm]`
- MUST use visual separators: `═══` for task start/end, `───` for steps
- MUST use status symbols: `▶` start, `✓` success, `✗` failure
- MUST track duration per step AND total duration
- Pass the logger lambda to jobs/services so sub-operations log to the same output

**MANDATORY Item-Level Logging (every loop iteration):**
- Every item MUST get a log line with `[Model:ID]` identifier
- Loops MUST show progress: `[N/total] (pct%)`
- Loops over >10 items MUST show ETA after first few iterations
- Log first 10, then every 100th, then final item (avoid flooding on large sets)
- Include identifying info: source_type, title truncated, slug, etc.

**Complete rake task boilerplate** (see `x.rake`, `rag.rake` for real examples):
```ruby
task :my_task => :environment do
  include GracefulShutdown
  log_path = Rails.root.join("log/my_task.log")
  log_file = File.open(log_path, "w")
  log_file.sync = true
  log = ->(msg) {
    line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
    puts line
    log_file.puts(line)
  }
  def kill_file_name; "my_task"; end

  begin
    task_start = Time.current
    log.call "═" * 60
    log.call "▶ MY TASK"
    log.call "  Log file: #{log_path}"
    log.call "  Kill file: touch tmp/.kill.my_task"
    log.call "═" * 60

    # Each step
    log.call ""
    log.call "▶ Step 1: Description"
    log.call "─" * 60
    step_start = Time.current

    items = MyModel.where(...)
    total = items.count
    log.call "  #{total} items to process"

    processed = 0
    items.find_each do |item|
      break if should_stop?
      processed += 1

      # Log first 10, every 100th, and last
      if processed <= 10 || processed % 100 == 0 || processed == total
        elapsed = Time.current - step_start
        rate = processed > 0 ? (elapsed / processed) : 0
        remaining = (total - processed) * rate
        eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
        pct = total > 0 ? ((processed.to_f / total) * 100).round(1) : 0
        log.call "  → [#{processed}/#{total}] (#{pct}%)#{eta} [MyModel:#{item.id}] #{item.name.to_s.truncate(50)}"
      end

      do_work(item)
    end

    duration = (Time.current - step_start).round(1)
    log.call "✓ Step 1 complete: #{processed} processed (#{duration}s)"

    total_duration = (Time.current - task_start).round(1)
    log.call ""
    log.call "═" * 60
    log.call "✓ MY TASK COMPLETE (#{total_duration}s)"
    log.call "═" * 60
  rescue => e
    log.call "✗ FATAL: #{e.class}: #{e.message}"
    log.call e.backtrace.first(5).join("\n")
    raise
  ensure
    log_file.close
  end
end
```

**Example output:**
```
[14:32:01.234] ════════════════════════════════════════════════════════════
[14:32:01.234] ▶ RAG SYNC
[14:32:01.234]   Log file: /app/log/rag_sync.log
[14:32:01.234]   Kill file: touch tmp/.kill.rag_sync
[14:32:01.235] ════════════════════════════════════════════════════════════
[14:32:01.240]
[14:32:01.240] ▶ Step 3: Queue ChunkContentJob for worthy sources
[14:32:01.240] ────────────────────────────────────────────────────────────
[14:32:01.340]   7167 worthy sources need chunking
[14:32:01.341]   → [1/7167] (0.0%) [ContentSource:123] tweet SF housing policy...
[14:32:01.342]   → [2/7167] (0.0%) [ContentSource:456] article YIMBY victory...
[14:32:01.350]   → [10/7167] (0.1%) [ContentSource:789] tweet Oakland school...
[14:32:01.890]   → [100/7167] (1.4%) ETA: 1m 12s [ContentSource:1234] tweet Budget...
[14:32:05.100]   → [7167/7167] (100.0%) [ContentSource:9999] article Final...
[14:32:05.101] ✓ Step 3 complete: 7167 jobs queued (3.9s)
```

**Graceful Shutdown:**
- Include `GracefulShutdown` concern
- Define `kill_file_name` for a short, memorable name
- Check `should_stop?` at start of each iteration
- MUST clean up kill file after graceful shutdown

### Service Logging Pattern (MANDATORY for new services)

All new services MUST include `VerboseLogging` concern and log with this format:
- `[ClassName:id].method_name - description`
- Use `indent do ... end` for nested operations
- Log start, progress, and completion of each major operation
- Log API calls with request/response details

**Example output:**
```
[ThreadIngestionService].process_urls - 3 URLs found
  [YouTubeUrlDetector].detect - YouTube video detected: abc123
  [YouTubeTranscriptService:abc123].fetch_transcript - calling Supadata API
    [YouTubeTranscriptService:abc123].fetch_transcript - success, 2345 chars
```

**Implementation:**
```ruby
class MyService
  include VerboseLogging

  def process
    log "[MyService].process - starting"
    indent do
      log "[MyService].process - step 1"
    end
  end
end
```

### Visual Log Format (for evals and major operations)

For high-visibility logs (evals, batch tasks, LLM calls), use this visual format:

```
═══════════════════════════════════════════════════════════════
▶ TASK START: Import users
───────────────────────────────────────────────────────────────
[14:32:01.234]   → Processing batch              batch=1/10
[14:32:01.891]   → Processing batch              batch=2/10
...
═══════════════════════════════════════════════════════════════
✓ TASK COMPLETE: Import users                   rows=1000 (4.2s)
```

**Key principles:**
- Double-line separators (═══) for major tasks
- Single-line separators (───) for loop iterations
- Timestamps: `[HH:MM:SS.mmm]`
- Indent nested operations with `→`
- Always include duration in ms/s at block completion
- Status symbols: `▶` start, `✓` success, `✗` failure

**For LLM calls with EVAL_VERBOSE=1:**
```
═══════════════════════════════════════════════════════════════
▶ LLM CALL: PostResearchService (Phase 1)
───────────────────────────────────────────────────────────────
INPUT:
  System: You are a research assistant...
  User: Research background context for...
───────────────────────────────────────────────────────────────
OUTPUT:
  Tool: complete_research
  {outline: {...}, sounds_like_garry: [...]}
═══════════════════════════════════════════════════════════════
✓ LLM COMPLETE: PostResearchService             tokens=4521 (12.3s)
```

**The core UX insight:** The message should POP, everything else (timestamps, metadata) should fade into the background visually.

**Kill files:** `touch tmp/.kill.ocr` (specific) or `touch tmp/.kill` (global)

| Job | Kill File |
|-----|-----------|
| ProcessJob | `.kill.process_job` |
| OCR | `.kill.ocr` |
| Transcriber | `.kill.transcribe` |
| Thread Enricher | `.kill.enricher` |
| Quote Fetcher | `.kill.quotes` |
| URL Crawler | `.kill.crawler` |
| Article Images | `.kill.images` |
| Media Import | `.kill.media_import` |
| Channel Classifier | `.kill.classifier` |
| News Scan | `.kill.news_scan` |
| YouTube Transcript | `.kill.youtube` |
| PDF Extraction | `.kill.pdf` |
| URL Fetcher | `.kill.url_fetcher` |
| RAG Sync | `.kill.rag_sync` |

## Testing

### Rake Tasks MUST Be Thin (CRITICAL — same rule as controllers)

**THIS IS THE #1 RECURRING SOURCE OF PRODUCTION BUGS. PAY ATTENTION.**

**Rake tasks are THIN ORCHESTRATION ONLY. ALL business logic MUST live in models/services with FULL test coverage. NO EXCEPTIONS.**

**All new rake tasks MUST be documented in MAINTENANCE.md.** Add the command under the appropriate section with a one-line description.

Rake tasks CANNOT be tested. Period. Every time logic lands in a rake task instead of a testable service, it ships untested and BREAKS IN PRODUCTION. This has happened repeatedly — services that "work in tests" but crash on the first real API call because the test stubs masked broken method signatures, wrong kwargs, or swallowed errors. The rake task is the LAST place you discover the bug, after it's already failed on real user data.

**The fundamental problem:** Mocha stubs silently accept ANY kwargs. Your test passes. Production explodes. The ONLY defense is writing service tests that verify the actual method signatures and response shapes you depend on. If you skip testing the service thoroughly because "it's just called from a rake task," you are shipping untested code.

**MANDATORY checklist before writing a rake task:**
1. Does it have conditional logic, error handling, or data transformation? → **Extract to a service/model method**
2. Does it call external APIs or do complex queries? → **Extract to a service/model method**
3. Can the core logic be unit tested? → If no, **refactor until it can be**
4. The rake task should ONLY contain: log setup, `begin/rescue/ensure`, and calls to tested methods
5. **Is every service method called by this rake task covered by a test that verifies the correct method signature (constructor kwargs vs method kwargs)?** → If no, **write that test before shipping**

**Extract into models/services:** Queries, data transformation, error handling, backfill logic, anything with edge cases
**Keep in rake tasks:** Log file setup, progress output, graceful shutdown wiring, calling tested methods

```ruby
# GOOD: Rake task is thin, logic is tested
task reanalyze: :environment do
  result = Writer.link_all!(logger: log)          # ← tested in writer_test.rb
  ReanalysisService.new(logger: log).run!          # ← tested in service test
end

# BAD: Logic buried in rake task, untested, breaks in prod
task reanalyze: :environment do
  ContentSource.where.not(author: nil).find_each do |source|
    writer = Writer.create!(name: source.author, slug: source.author.parameterize)  # crashes on unicode
    source.update_column(:writer_id, writer.id)
  end
end
```

### Stubbing
**Stubbing:** Uses Mocha (`require "mocha/minitest"`), NOT WebMock. Use `.stubs()` and `.expects()` on instances/classes.

**DANGER: Mocha stubs silently accept ANY kwargs.** If you stub `AnthropicAdapter.any_instance.stubs(:chat).returns(...)`, the stub will happily accept `adapter.chat(model: "haiku", wrong_param: true)` — kwargs that the REAL method would reject with `ArgumentError`. Your tests pass, production crashes. This has caused multiple production outages.

**Defensive patterns against silent stub masking:**
- Test that constructor kwargs are correct: verify `AnthropicAdapter.new(model: MODEL_HAIKU)` vs `adapter.chat(model: ...)` — model goes in constructor, NOT in chat()
- Test response shape: `AnthropicAdapter#chat` returns `{ content: "..." }`, NOT `{ text: "..." }`. If your service reads `response[:text]`, the stub with `{ text: ... }` passes but production returns `nil`
- When writing a new service that calls an adapter, write a test that verifies the exact call signature (which kwargs go to `new` vs which go to the method)

**No external API calls** - all stubbed in `test_helper.rb`:
| Service | Stub |
|---------|------|
| X/Twitter | `XApiService.any_instance.stubs(...)` |
| Firecrawl | `FirecrawlService.stubs(:scrape)` |
| Anthropic | `AnthropicAdapter.any_instance.stubs(:chat)` |
| OpenAI | `EmbeddingService.stubs(:embed)` |
| S3 | `:test` service (local disk) |

**Eval tests:** Use `PROMPT_EVAL=1` to bypass stubs for real LLM testing

**Smoke tests:** Use `API_SMOKE=1` to test external APIs with real calls:
```bash
API_SMOKE=1 bin/rails test test/smoke/external_apis_test.rb           # All APIs
API_SMOKE=1 bin/rails test test/smoke/external_apis_test.rb -n /youtube/  # Just YouTube
```

| API | Service | Credential Path |
|-----|---------|-----------------|
| YouTube transcripts | Supadata | `supadata.api_key` |
| PDF OCR | Mistral | `mistral.api_key` |
| Web scraping | Firecrawl | `firecrawl.api_key` |
| Twitter | X API | `x.bearer_token` |
| Embeddings | OpenAI | `openai.api_key` |
| Video transcription | Groq Whisper | `groq.api_key` |
| Districts | Cicero | `cicero.api_key` |
| Web search | Exa | `exa.api_key` |

## Queue Monitoring

```bash
rake queue:doing     # BEST: Shows ps + claimed jobs + recent ProcessingRuns
rake queue:status    # Queue depths and job types
rake queue:workers   # Check if workers are alive (11-min threshold)
rake queue:watch     # Live dashboard (refreshes every 3s)
rake queue:failures  # Show recent failures with backtraces
rake queue:retry_failed  # Retry all failed jobs
```

**See what workers are doing (process title shows current job):**
```bash
ps aux | grep "worker:"
# Output: worker: ProcessJob(#1234, conv_abc)
# Output: worker: PostReingestJob(#237)
```

**Timeouts & thresholds:**
- **OVERALL_TIMEOUT**: 15 minutes (ProcessJob & PostReingestJob)
- **System monitoring threshold**: 16 minutes (15 min job + 1 min buffer)
- Jobs taking <15 min are normal; only flag as "stuck" after 16+ min
- Solid Queue `process_alive_threshold`: 16 minutes (configured in `config/initializers/solid_queue.rb`)

**Stuck/dead workers:**
```bash
# Check claimed jobs (being processed)
bin/rails runner "SolidQueue::ClaimedExecution.includes(:job).each { |c| puts c.job.class_name }"

# Release stuck claimed jobs (only if >16 min old)
bin/rails runner "SolidQueue::ClaimedExecution.where('created_at < ?', 16.minutes.ago).find_each { |c| c.job.prepare_for_execution; c.destroy }"

# Clear dead worker registrations (16+ min stale heartbeat)
bin/rails runner "SolidQueue::Process.where('last_heartbeat_at < ?', 16.minutes.ago).destroy_all"
```

**Web dashboard:** `/jobs` (admin only)

**Processing logs in DB (for ProcessJob):**
```bash
# Find what an XPost is doing
bin/rails runner "xp = XPost.find(ID); puts xp.processing_step; puts ProcessingRun.where(x_post: xp).last&.status"

# See outcomes for a specific run
bin/rails runner "ProcessingRun.find(ID).outcomes.each { |o| puts \"#{o.operation_type}: #{o.outcome} (#{o.duration_ms}ms)\" }"

# Recent errors across all runs
bin/rails runner "ProcessingOutcome.where(outcome: 'api_error').order(created_at: :desc).limit(10).each { |o| puts o.error_message }"

# IngestLog timeline for an XPost
bin/rails runner "IngestLog.where(x_post_id: ID).order(:created_at).each { |l| puts \"[#{l.level}] #{l.step}: #{l.message}\" }"
```

**Research telemetry (for PostReingestJob):**
```bash
# See tool call progress during Phase 1 research
bin/rails runner "run = ProcessingRun.last; puts run.current_step_detail"
# Output: {"tool_call_count"=>5, "last_tool"=>"search_knowledge", "last_tool_at"=>"2026-02-02T10:30:00Z"}

# Phase timing
bin/rails runner "run = ProcessingRun.last; puts \"Phase 1: #{run.phase_1_duration}s, Phase 2: #{run.phase_2_duration}s\""

# Full research prompt/response
bin/rails runner "run = ProcessingRun.last; puts run.research_prompt.truncate(500)"
```

**Telemetry rake tasks:**
```bash
rake telemetry:verify   # Check if all posts have ProcessingRuns
rake telemetry:backfill # Create ProcessingRuns from existing Post data
rake telemetry:stats    # Show ProcessingRun statistics
```

**Admin UI:** `/admin/processing_runs` - visual dashboard for job runs and outcomes

**Sentry Daily Loop:**
1. `rake sentry:issues` - check for unresolved errors
2. Read stack trace, understand root cause
3. Fix the code
4. Re-run affected job (idempotent)
5. Verify fix in Sentry
6. `rake sentry:resolve[ID]`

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

### Test Failure Investigation (MANDATORY)

**Always investigate EVERY test failure and error in the full suite.** Never assume a failure is "pre-existing" or "unrelated to our changes" without reading the test code and understanding exactly why it fails. Fixtures, routes, layouts, and model changes can have non-obvious ripple effects across the test suite (e.g., adding fixtures can break unrelated tests that scan all records). After running the full suite, read every failure/error, trace it to root cause, and fix any that our branch introduced — even indirectly.

### Test Commands
| Command | What it runs |
|---------|--------------|
| `bin/test-lane` | Rails tests in a claimed DB lane |
| `bin/test-lane --eval test/evals/<suite>.rb` | Eval tests in a claimed DB lane |
| `npm run test` | React/Vitest tests |
| `API_SMOKE=1 bin/test-lane test/smoke/` | Smoke tests (real external API calls) |

**Garry's shorthand:**
- **"run regular"** = `bin/test-lane` + `npm run test`
- **"run evals"** = `bin/test-lane --eval test/evals/<suite>.rb`
- **"run smoke"** = `API_SMOKE=1 bin/test-lane test/smoke/`
- **"run all"** = all of the above (use 2 lanes for rails + evals simultaneously)

### Test Lanes (DB Isolation)

Two DB lanes so up to 2 test suites can run simultaneously without collisions.
See [docs/TESTING.md](docs/TESTING.md) for full architecture and diagrams.

- 2 lanes (A, B), each with 8 parallel worker databases
- `bin/test-lane` claims a lane automatically (atomic `mkdir`)
- Max 2 concurrent runners — 3rd runner is blocked
- Lock dirs: `tmp/test_lanes/lane_{a,b}/` (contain PID file)
- Stale locks auto-cleaned on next run; manual: `bin/rails test_lanes:clear_locks`
- Lane databases created on first use; or run `bin/setup-test-lanes` to pre-create

```bash
# Run 2 suites simultaneously
bin/test-lane 2>&1 | tee /tmp/test_output.txt &
bin/test-lane --eval test/evals/chat_eval_test.rb 2>&1 | tee /tmp/eval_output.txt &
wait
```

**Rake tasks:**
| Task | Purpose |
|------|---------|
| `test_lanes:status` | Show lane locks, PIDs, database names |
| `test_lanes:clear_locks` | Remove stale lock dirs |
| `test_lanes:setup` | Pre-create databases for both lanes |
| `test_lanes:selftest` | Automated verification of lane system |

### Test Output
**Always save test output to a file** - don't rely on scrollback:
```bash
bin/test-lane 2>&1 | tee /tmp/test_output.txt
```
Then read `/tmp/test_output.txt` to find failures instead of re-running.

### Bash Command Construction
- Don't mix `&&` with `| head` or `| tail`
- Use command flags instead of pipes (`git log -n 10` not `git log | head`)
