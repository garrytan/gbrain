# Architecture

**Purpose:** Models, services, auth, and frontend stack for Garry's List.
**When to read:** Before ANY work on models, services, controllers, views, or understanding codebase structure.
**Last updated:** 2026-02-22

> This is the authoritative source for codebase structure. CLAUDE.md links here.

## Core Models

- `User` - Auth, admin flag. `verified?` delegates to `membership&.active?`
- `Membership` - Application & membership lifecycle (draft/applied/approved/active/expired/rejected). Belongs to User.
- `StripePayment` - Payment records for membership activation (pending/completed/failed)
- `Post` - Blog posts with ActionText, visibility (public/members_only), status (draft/published/archived)
- `Comment` - Threaded comments (active members only)
- `Session` - Rails 8 authentication
- `EmailEvent` - Resend webhook events (sent/delivered/opened/clicked/bounced/complained). Grouped by `resend_email_id`. Bounce detection via `EmailEvent.bounced?(email)`.

## RAG & Content Models

- `ContentSource` - Articles, tweets, docs with thread fields (conversation_id, parent_content_source_id)
- `ContentChunk` - Text chunks with OpenAI embeddings for vector search
- `ContentBundle` - Groups related content (threads, quotes) for AI
- `ContentBundleItem` - Bundle membership with role (root, quoted, thread_item, linked_article, thread_context)
- `XAccount` - Tracked X/Twitter accounts
- `TweetLink` - Tweet->article relationships with sentiment
- `Channel` - Classification ontology (issue, race, proposition, politician, region, system). "ignored" = non-political
- `XPost` - Cached tweets with `channel_id` FK
- `XThread` - X thread posts designed by LLM from blog posts. JSONB `tweets` array (3-8 tweets). Status: draft/scheduled/posting/posted/failed/cancelled. `belongs_to :post`, `belongs_to :created_by`
- `Writer` - Journalist/author tracked for coverage analysis and bias detection
- `Investigation` - Saved data investigation with findings and session transcript

## Key Services

| Service | Purpose |
|---------|---------|
| `XApiService` | Twitter API v2 (fetch_user_tweets, fetch_thread, search_user_tweets) |
| `ThreadIngestionService` | Recursive tweet ingestion with URL crawling + bundle creation |
| `ContentMediaProcessor` | Unified media handling (attachments, og:images, OCR) |
| `ContentBundleBuilder` | Bundle creation/lookup for non-tweets |
| `ContentBundleFormatter` | Structured markdown for AI |
| `PostGenerationService` | Claude Opus generates blog posts from bundles |
| `PostWriterTools::*` | 9 read-only tools for Writer Chat agent (view_draft, search_knowledge, create_edit_plan, etc.) |
| `PostWriterExecutionTools::*` | Write-capable tools for Opus execution agent (replace_text, write_field, write_body, read_draft) |
| `PostWriterAgentService` | Tool-calling Opus agent that executes `revise` edits via read/replace workflow |
| `PostWriterJob` | Executes Writer Chat edit plans: dispatches to agent service or legacy section revision |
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
| `FactCheckService` | Opus-powered fact-check pipeline: extract claims → parallel evidence blast → Haiku condense → Opus judge |
| `FactCheckApplyService` | Applies admin-accepted fact-check corrections: Phase 1 (SafeTextPatcher) + Phase 2 (LlmTextPatcher) with body truncation guards |
| `SafeTextPatcher` | Exact-match safe text patching with unique-occurrence guard |
| `UrlExtractor` | Extracts URLs from markdown body + related_links |
| `LinkValidatorService` | Parallel HTTP HEAD link reachability checks |
| `OembedService` | Unified oEmbed client for Instagram, TikTok, Threads |
| `SupadataTranscriptService` | Extends YoutubeTranscriptService for all Supadata platforms (TikTok, Instagram, etc.) |
| `SocialMediaEmbedRenderer` | Static card rendering for social media embeds (Instagram, TikTok, Threads) |
| `InstagramUrlDetector` | Instagram URL detection + post ID extraction |
| `TiktokUrlDetector` | TikTok URL detection + video ID extraction |
| `ThreadsUrlDetector` | Threads URL detection + post ID extraction |
| `UserBlockCascade` | Cascades device + IP blocks when a user is blocked/unblocked |
| `SourceNetworkService` | Maps journalist source networks from article citations |
| `WriterFingerprintService` | Generates ideological fingerprint for a journalist from article corpus |

## Chat Tools (User-Facing)

- `SaveMemoryTool` - Saves user facts, links to channels via `channel_id` FK. Categories: issue, politician, group, personal, behavior, voting, civic, influence, product
- `UpdateUserProfileTool` - Updates core political profile (positions, politicians)
- `SearchKnowledgeTool` - RAG search for tweets, articles, policy content
- `WebSearchTool` - Public web search via Exa API (rate limited per user)
- `FactCheckTool` - Admin-only: fact-check article by URL via FactCheckService (:editor mode)
- `AnalyzeArticleTool` - All users: analyze/critique article by URL via FactCheckService (:critic mode)

## Admin Chat Tools (CLI via `bin/gl`)

- `ReadModelSchemaTool` - Model introspection with annotations (columns, associations, status lifecycles, quirks, JSONB schemas)
- `CronStatusTool` - View cron job status and recent runs
- `DeploymentStatusTool` - Check Fly.io deployment status
- `JobInspectorTool` - Inspect SolidQueue jobs (running, failed, pending)
- `LogReaderTool` - Read application logs
- `OutletProfileTool` - Outlet/newsroom configuration and stats
- `SearchArticlesTool` - Search articles in the content pipeline
- `WriterProfileTool` - Writer/journalist profile and coverage stats
- `SessionLogTool` - Read CLI investigation session logs
- `ListInvestigationsTool` - List saved investigations
- `CorpusSearchTool` - Search journalist article corpus (Captain + RAG)
- `IngestUrlTool` - Ingest a URL into the content pipeline
- `ReadArticleTool` - Read and analyze an article by URL

## Schema Documentation Infrastructure

All 130 AR models have structured `== Data Documentation ==` annotations. See [docs/schema/index.md](schema/index.md).

- `ModelAnnotationParser` - Extracts annotations from model files (status lifecycles, key columns, quirks, JSONB schemas, non-standard FKs)
- `SchemaScaffoldGenerator` - Generates `docs/schema/*.md` from annotations + Rails introspection. Run via `bin/rails schema:scaffold`
- `SchemaAnnotationTest` - CI test enforcing annotation coverage (every AR model, every JSONB/status column)
- Skills: `/data` (query workflow), `/schema-update` (annotation maintenance)

## Writer Chat (Post Gen 2.0)

Split-view editor where admins collaborate with a Sonnet agent to improve posts. Plan → Approve → Execute pipeline.

- **ChatResponderService** (writer_chat mode) — Runs Sonnet with ~12-15K tokens of article context (full body, outline, research briefing, key facts, sources). Adaptive thinking. PostWriterTools available.
- **PostWriterTools::*** — 9 read-only planning tools: `view_draft`, `view_outline`, `view_research`, `compare_versions`, `search_knowledge`, `search_web`, `search_garry_takes`, `create_edit_plan`
- **PostWriterExecutionTools::*** — 4 write-capable tools for the Opus execution agent: `read_draft`, `replace_text`, `write_field`, `write_body`. Separate namespace prevents accidental mutation during planning.
- **PostWriterAgentService** — Tool-calling Opus agent (via `ToolCallingLoop`) that executes `revise` edits by reading the draft and making surgical replacements. Replaces brittle section-index parsing.
- **PostWriterJob** — Executes the edit plan: dispatches `revise` edits to `PostWriterAgentService`, legacy `revise_section`/`revise_full` to inline Opus calls
- **WriterChat.tsx** — React split-view: left pane is chat, right pane has Draft/Research/Outline/Edit Plan tabs with a Regenerate button
- **ChatConversation** — Polymorphic `context` (Post) + `working_draft` JSONB stores the edit plan between chat and job execution

## Auth

- **Authentication:** Rails 8 built-in auth + Google OAuth via `oauth2` gem
- Controllers: `OauthController`, `RegistrationsController`, `Admin::*`
- **API auth:** `Api::BaseController` — Bearer token via `Authorization` header, per-IP rate limiting. `Api::ToolsController` (CLI production RPC, write-gated, 120 req/min)
- **Authorization:** `permit` declarations in controllers via `Authorizable` concern
  - Three roles: `author`, `editor`, `admin` (from `NewsroomMembership`)
  - Super admins (`user.admin?`) bypass all role checks
  - `current_newsroom_membership` helper for role-based scoping
  - See [docs/SECURITY.md](SECURITY.md) for full details

## Frontend

- **Stimulus**: Default Rails JS framework for simple interactivity
- **React + TypeScript**: For complex interactive components (admin tables with optimistic updates)
- **esbuild**: Bundles React/TSX files from `app/javascript/react/` to `app/assets/builds/`
- **Vitest**: React component testing (`npm run test`)

| Path | Content |
|------|---------|
| `app/javascript/react/` | React components (*.tsx) |
| `app/javascript/react/shared/chatUtils.tsx` | Shared chat utilities (SSE parser, streaming reducer, message components) used by ChatApp and AdminChatPanel |
| `app/javascript/react/AdminChatPanel.tsx` | Admin sidebar chat panel (mounted in admin layout, turbo-permanent) |
| `app/javascript/react/test/` | Vitest tests (*.test.tsx) |
| `app/assets/builds/` | Compiled JS bundles (gitignored) |
| `app/javascript/controllers/admin_panels_controller.js` | Stimulus controller for resizable admin panels (left sidebar + right chat), drag-to-resize, Cmd+K shortcut |
| `vitest.config.ts` | Vitest configuration |

**Dev workflow:** `bin/dev` runs `npm run watch` alongside Rails server.
**Build:** `npm run build` (runs automatically in Dockerfile for production).

**Asset-leak guard (`lib/block_sensitive_assets_middleware.rb`):** Propshaft 1.x has no extension allowlist and `app/javascript/` is on its load path, mixing legitimately-served JS (`application.js`, importmap pins) with raw `.tsx`/`.ts` source, vitest `test_mocks/`, the `.manifest.json` index, and esbuild `.map` files. `config.assets.excluded_paths` cannot subdirectory-exclude (it only removes whole load-path entries). A Rack middleware sits second in the stack (right after `FlyClientIpMiddleware`, before any static-file middleware) and 404s every HTTP method for `/assets/*` matching `.tsx`, `.ts`, `.map`, `.manifest.json`, or `test_mocks/`. It percent-decodes `PATH_INFO` before matching so `%2E`/`%2F` smuggling cannot bypass the regex. Production esbuild builds run without `--sourcemap` so no `.map` files ship. See `config/initializers/assets.rb` for the full rationale.

### Hotwire/Turbo Patterns

**POST redirects must use `status: :see_other`:**
Turbo intercepts form submissions. After a POST, Turbo expects a 303 See Other to follow the redirect. Without it, the browser stays on the form page.

```ruby
# WRONG — Turbo won't follow the redirect
redirect_to edit_post_path(@post), notice: "Saved"

# CORRECT — Turbo follows the redirect
redirect_to edit_post_path(@post), notice: "Saved", status: :see_other
```

**Forms inside Turbo frames need `turbo_frame: "_top"` for full-page navigation:**
By default, forms inside a `<turbo-frame>` render responses within that frame. To break out and navigate the whole page:

```erb
<%= form_with url: some_path, data: { turbo_frame: "_top" } do |f| %>
```

**Both patterns together for forms in frames that redirect after POST:**
When a form is inside a Turbo frame AND redirects after POST, you need BOTH:

```erb
<%# View — break out of the frame %>
<%= form_with url: create_path, method: :post, data: { turbo_frame: "_top" } do |f| %>
  ...
<% end %>
```

```ruby
# Controller — tell Turbo to follow the redirect
def create
  @thing = Thing.create!(params)
  redirect_to edit_thing_path(@thing), notice: "Created", status: :see_other
end
```

Missing either one causes the form to appear stuck on the same URL after submission.

### View State Partials

For pages with multiple states (e.g., generating → failed → ready), use a dispatcher pattern with state-specific partials:

```
app/views/desk/posts/
├── edit.html.erb           # Dispatcher — picks partial based on state
├── _edit_processing.html.erb  # "generating" state
├── _edit_failed.html.erb      # "failed" state
└── _edit_form.html.erb        # Normal edit form
```

**Dispatcher pattern:**
```erb
<%# edit.html.erb %>
<%= turbo_frame_tag "main_content" do %>
  <% if @post.generation_processing? %>
    <%= render "edit_processing", post: @post %>
  <% elsif @post.generation_status_failed? %>
    <%= render "edit_failed", post: @post %>
  <% else %>
    <%= render "edit_form", post: @post %>
  <% end %>
<% end %>
```

**Why this pattern:**
- **Server-side testable** — render each partial directly in controller tests with fixture data
- **No E2E/JS needed** — assert HTML content without browser automation
- **Turbo refresh** — meta refresh or Turbo Stream can re-render the page, picking up state changes
- **Progressive enhancement** — works without JS; Turbo just makes it smoother

**Testing example:**
```ruby
test "edit shows processing state during generation" do
  post = posts(:generating_post)  # fixture with generation_status: "generating"
  get edit_newsroom_post_path(newsroom, post)
  assert_select ".generation-progress"  # from _edit_processing.html.erb
end

test "edit shows failed state with retry button" do
  post = posts(:failed_post)  # fixture with generation_status: "failed"
  get edit_newsroom_post_path(newsroom, post)
  assert_select "button", text: /Retry/
end
```

### Avoid Split View State

**Strongly discourage** mixing server-rendered state with React components that fetch their own data. This is an admin CRUD app — split state is almost never necessary:

```erb
<%# BAD — server renders shell, React fetches data via API %>
<div data-react="PostEditor" data-post-id="<%= @post.id %>"></div>
```

```tsx
// BAD — component mounts, then fetches, then renders "real" UI
useEffect(() => {
  fetch(`/api/posts/${postId}`).then(setPost);
}, []);
```

**Problems:**
- Two sources of truth (server state vs client state)
- Loading spinner dance on every page load
- Stale data bugs when server and client diverge
- Harder to test (need both controller tests AND JS tests)
- SEO/accessibility issues with empty initial render

**Instead, choose ONE approach:**

1. **Server-rendered + Turbo** (preferred for most cases):
   - Render full HTML on server
   - Use Turbo Frames/Streams for updates
   - Stimulus for simple JS interactivity
   - For "real-time" updates: LLM writes to PG/Redis → Turbo Stream broadcasts HTML, or meta refresh polls

2. **React with server-provided props** (only for complex interactive UIs like drag-and-drop, rich text):
   ```erb
   <%# GOOD — server provides ALL data, React just renders %>
   <%= react_component "PostEditor", post: @post.as_json(include: :authors) %>
   ```
   - No client-side fetch needed
   - Single source of truth (server)
   - Component is immediately interactive

The only valid reason for client-side fetch is **user-initiated actions** (search, load more, etc.) — not initial page hydration or streaming updates.

## File Locations

| Path | Content |
|------|---------|
| `app/views/` | Views, layouts |
| `app/assets/tailwind/application.css` | Tailwind config |
| `config/routes.rb` | Routes |
| `data_science/` | Project docs (code in `lib/tasks/`, `app/services/`) |
| `MAINTENANCE.md` | Rake tasks, troubleshooting, recovery |

**Seeds:** `seeds:export/import/upload/download`. RAG: `rag:sync` (idempotent, queues BulkJobs). ContentChunks NOT exported.
