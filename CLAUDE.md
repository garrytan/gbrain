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
> **Full pipeline, ASCII flow diagrams, and commands:** See [MAINTENANCE.md](MAINTENANCE.md#x-twitter-sync)

Quick ref: `bin/rails x:ingest`, `bin/rails "x:ingest[2026-01-01]"`, `skip_fetch=true`, `sequential=true`, `REINGEST_PUBLISHED=1`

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

**Correct pattern:** RAG stores text chunks + embeddings + minimal ID references. RAG returns pointers to real objects (e.g., `post_id` in metadata). Rendering loads the actual domain object and uses its current data — never stale copies.

**RAG Sync Warning:** Never follow links within content when syncing to RAG (prevents infinite loops). BlogPostRagService extracts plain text only.

## Prompt Evaluation System

> **Full eval docs:** See [docs/EVALS.md](docs/EVALS.md) for architecture, eval suites table, case tables, S3 storage, caching, PG approval score, and adding new eval cases.

**CRITICAL:** All eval tests make real LLM API calls and cost money. They take a long time.

**CRITICAL:** Eval tests NEVER touch the development database. Use JSON fixtures only (`test/evals/fixtures/`). Use fixture loaders (`BundleFixtureLoader`, `CommentaryFixtureLoader`) to populate test lane DB.

**When to Run Evals (MANDATORY — NO EXCEPTIONS):**
- **ANY change to prompts, prompt workflow, tools, tool definitions, prompt builders, eval tests, eval fixtures, eval YAML cases, or eval judges** — you MUST run the affected evals before considering the task complete. Don't wait for approval — kick them off in the background as soon as code changes are done.
- **Prompt changes are NOT verified by unit tests alone.** Only evals verify that the LLM actually follows the prompt instructions. Both must pass.
- Before/after prompt changes — verify you didn't break existing behavior
- **Non-deterministic failures are expected** — consistent failure across 2+ runs = real problem.
- **Before prompt changes:** check baseline with `bin/rails "eval:list[main]"`, compare after with `bin/rails "eval:compare[main,<branch>]"`. See [docs/EVALS.md](docs/EVALS.md) for full 5-step workflow.

**Run commands:**
```bash
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/chat_eval_test.rb 2>&1 | tee /tmp/eval_output.txt &
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb 2>&1 | tee /tmp/postgen_eval.txt &
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/applicant_affinity_eval_test.rb 2>&1 | tee /tmp/affinity_eval.txt &
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/applicant_affinity_eval_test.rb -n /pro_tech/ 2>&1 | tee /tmp/affinity_eval.txt &
```

**KEY:** Always `| tee /tmp/<name>.txt &` for eval tests so Garry can read output later.

**Env vars:** `EVAL_CACHE=0` (disable cache), `EVAL_CACHE_CLEAR=1` (bust stale cache), `EVAL_JUDGE_CACHE=0` (rerun judges fresh). Cache is ON by default.

**Cache Invalidation Contract (MANDATORY):**
- When changing ANY file under `app/services/` or `app/services/concerns/` used by an eval-tested service: check that file is in the runner's `PROMPT_SOURCE_FILES`. If not, add it.
- After running evals with a cache miss (fresh generation): check `[FILE TRACE]` output. If files appear that aren't in `PROMPT_SOURCE_FILES`, update the list and commit.
- Run `bin/rails eval:cache:traced_files` to verify — the trace manifest is the source of truth.
- All runners use `EvalCache.read`/`EvalCache.write` (atomic, validated, versioned). Never bypass with raw `File.write`.

## Working Style with Garry

### Communication
- **Just do it** - Don't explain, execute. Garry will interrupt if wrong.
- **No over-confirmation** - Don't ask "should I proceed?"
- **Be direct** - Skip preamble and caveats.
- **Explain during long waits** - When running long commands or doing multi-step debugging, output your reasoning: what theories you have, what you're checking, what you expect to find. Don't go silent for extended periods.

### Logging Preferences
- **No truncation** - Never truncate log output. Show full prompts, responses, and data.
- **EVAL_VERBOSE=1** - When verbose is enabled, output complete inputs and outputs.

### Git Branches
**NEVER rename, delete, or create branches without explicit user approval.** Especially when catching up to main — rebase onto main, do NOT rename the branch. Branch names are chosen deliberately; changing them breaks Conductor workspace tracking and PR references.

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

### Workspaces & Database
> **Full setup docs:** See [MAINTENANCE.md](MAINTENANCE.md#workspace-management)

Quick ref: `bin/setup-workspace`, `bin/rails "db:backup:restore[latest,prod]"`, `bin/rails db:prod:start`

**For Claude (prod DB):** Track proxy state across session. Check `tmp/pids/prod_db_proxy.pid` for state. If proxy not running, ask user to run `bin/rails db:prod:start`. Once confirmed running, use `PROD_DB=1 bin/rails runner "..."` freely without re-checking. Safety: read-only queries only.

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

> **Boilerplate, examples, and visual log format:** See [docs/BATCH_PROCESSING.md](docs/BATCH_PROCESSING.md)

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

**Graceful Shutdown:** Include `GracefulShutdown`, define `kill_file_name`, check `should_stop?`, clean up kill file.

**Service Logging:** All new services MUST include `VerboseLogging` concern. Format: `[ClassName:id].method_name - description`

## Testing

### Rake Tasks MUST Be Thin (CRITICAL — same rule as controllers)

**THIS IS THE #1 RECURRING SOURCE OF PRODUCTION BUGS. PAY ATTENTION.**

**Rake tasks are THIN ORCHESTRATION ONLY. ALL business logic MUST live in models/services with FULL test coverage. NO EXCEPTIONS.**

**All new rake tasks MUST be documented in MAINTENANCE.md.** Add the command under the appropriate section with a one-line description.

Rake tasks CANNOT be tested. Period. Every time logic lands in a rake task instead of a testable service, it ships untested and BREAKS IN PRODUCTION. The ONLY defense is writing service tests that verify the actual method signatures and response shapes you depend on.

**MANDATORY checklist before writing a rake task:**
1. Does it have conditional logic, error handling, or data transformation? → **Extract to a service/model method**
2. Does it call external APIs or do complex queries? → **Extract to a service/model method**
3. Can the core logic be unit tested? → If no, **refactor until it can be**
4. The rake task should ONLY contain: log setup, `begin/rescue/ensure`, and calls to tested methods
5. **Is every service method called by this rake task covered by a test that verifies the correct method signature (constructor kwargs vs method kwargs)?** → If no, **write that test before shipping**

### Stubbing
> **Full patterns:** See [docs/TESTING.md](docs/TESTING.md#stubbing-patterns)

**DANGER:** Mocha stubs silently accept ANY kwargs. Your test passes, production crashes. Always verify exact call signatures and response shapes.

## Queue Monitoring

> **Full ops commands:** See [MAINTENANCE.md](MAINTENANCE.md#queue-monitoring)

Quick ref: `rake queue:doing` (best), `rake queue:status`, `rake queue:workers`, web dashboard `/jobs`

**NEVER use comma-separated queue strings in queue.yml.** Workers silently poll for literal `"high,default"` queue. Use proper YAML arrays.

## Known Issues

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

Two DB lanes so up to 2 test suites can run simultaneously without collisions. 2 lanes (A, B), 8 parallel workers each. `bin/test-lane` claims automatically.
> **Architecture & details:** See [docs/TESTING.md](docs/TESTING.md)

### Test Output
**Always save test output to a file** - don't rely on scrollback:
```bash
bin/test-lane 2>&1 | tee /tmp/test_output.txt
```
Then read `/tmp/test_output.txt` to find failures instead of re-running.
