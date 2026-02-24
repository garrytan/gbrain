# TODOs

Tracked tasks and future work for Garry's List.

## P1: Should Do

- [x] **Extract eval docs from CLAUDE.md into `docs/EVALS.md`** — DONE: CLAUDE.md slimmed from 1216 → ~500 lines. Eval docs → `docs/EVALS.md`, batch processing → `docs/BATCH_PROCESSING.md`, stubbing → `docs/TESTING.md`, ops → expanded `MAINTENANCE.md`. Zero information loss.
- [x] **Load all user memories into chat context (remove limit(10))** — DONE (2a206f9f): Removed limit(10) from ChatContextBuilder. All active memories now loaded, ordered by confidence desc then recency.
- [ ] **Inspect multi-pass improvement insights in production** — Verify that `improvements_for_next_pass` and `suggested_searches` from Sonnet drafts flow correctly into Opus max-thinking regenerations. Check that Phase 1 research agent actually uses `suggested_searches` as priority web queries, and that Phase 2 writing prompt includes prior insights. Tune prompt language based on real data (e.g., are the suggested_searches too vague? too specific?). **Where to start:** Regenerate a post with Sonnet (default), inspect `post.structured_content["meta"]` for `improvements_for_next_pass` and `suggested_searches`. Then regenerate same post with Opus checkbox, check `post.generation_prompt` for "Prior Generation Insights" section and `post.research_context` for evidence that priority searches were executed. **Depends on:** Tiered model selection deployment, at least 5 Sonnet→Opus regeneration cycles for data.
- [ ] **Story Finder "search for more sources" on post edit page** — Add the Story Finder cluster/evidence UI (the same card + evidence + [+] buttons from the channel show page) to the bottom of the admin post edit partial as an expandable section. Hidden behind a "Search for more sources" button that triggers an async Exa search scoped to the post's channels/topic, returns cluster cards with [+] buttons that append URLs to the "revise post instructions" textarea (the existing `user_prompt` field used by reingest). This reuses `ExaService`, `NewsScanClusteringService`, and the cluster card markup already built for Story Finder. **Why:** Currently admins must manually find and paste source URLs when revising a post. This puts the Exa-powered source discovery directly in the editing flow — search, scan evidence, click [+], revise. Much more elegant than switching to the channel page. **Where to start:** `app/views/admin/posts/_form.html.erb` (add expandable section after the revision textarea), new controller action `search_sources` on `Admin::PostsController` that calls ExaService + NewsScanClusteringService for the post's channels, returns a Turbo Frame with cluster cards. Reuse `.cluster-card`, `.evidence-item`, `.add-btn` CSS and `story-composer` Stimulus controller (target the revision textarea instead of composer textarea). **Depends on:** Story Finder v1 (complete), ExaService, NewsScanClusteringService.

## In Progress

### Welcome Members System
- [ ] **JS tests for UI loading state fixes** - Add Vitest/Stimulus tests for all loading state changes: AdminBar.tsx (auto-dismiss errors after 5s in handleRegenerate/handleReingest), VideoThumbnailSelector.tsx (auto-dismiss errors after 5s in saveFrame), media_actions_controller.js (button disable + opacity during setFeatured fetch), pin_button_controller.js (button disable + opacity during submit fetch). Also test Turbo `data-turbo-submits-with` behavior on admin ERB views: memberships index/show, application_detail, feature_flags, users/show.
- [x] **MembershipReviewer.tsx** - DONE (v0.23.0.0): Keyboard-driven membership review with preloaded data, optimistic updates, welcome email preview panel
- [x] **InboxQueue.tsx** - DONE (v0.23.0.0): Three-column inbox queue with keyboard shortcuts, edit mode, user context panel
- [x] **UserContextBuilder** - DONE (v0.23.0.0): Unified context builder for all channels. Chat gets essays + channel prefs
- [x] **DigestMailerHelper → UserEmailHelper rename** - DONE (v0.23.0.0): Shared helper included by both DigestMailer and UserMailer
- [x] **Welcome email evals** - DONE (v0.23.0.0): Judge + runner + 4 YAML cases
- [x] **Integration test for full conversation cycle** - DONE (v0.23.0.0): Full cycle with correct threading headers
- [ ] **Daily digests** - Move from weekly to daily email digests (P2). DigestRun already has `frequency` column. Need to add "daily", adjust content selection, ensure admin approval workflow is fast enough
- [ ] **Custom batch emails** - Extend DigestRun with `targeting_criteria` JSONB for sending to cross-sections of users (P3)
- [x] **Auto-improving response prompts** - DONE (v0.24): Rewrite examples section in ResponsePromptBuilder + admin edit memory extraction
- [ ] **Confidence-based auto-send** - Auto-send simple replies that score >0.9 on eval criteria (P3). Blocked by response evals

### Chat Analytics
- [x] **Per-message async channel classification for topic heatmap** — DONE: `ChatMessageClassifierService` with Haiku LLM, `ChannelClassifier` concern extracted from `XPostClassifierService`, migration adds `channel_id` + `classified_at` to `chat_messages`, background job with cache-based dedup, `classified_topic_summary` on `ChatMessage`, backfill rake task `chat:classify`.
- [x] **Search quality tracking (result_count in tool_call_log)** — DONE: Added `result_count` to tool_call_log by parsing "Found N source(s)" from search results. Enables distinguishing 0-result from thin-result searches.
- [ ] **Agent meta prompt reliability (wished_for/gaps/confused_by)** — The system prompts (`config/system_prompts/garry_agent.txt:866-882`, `garry_agent_admin.txt:153-169`) define `<!-- agent_meta: {"wished_for": "...", "gaps": [...], "confused_by": "..."} -->` format. Extraction logic exists in `messages_controller.rb:193-216`. But the LLM doesn't reliably output these fields — most assistant messages have no agent_meta at all. The `/admin/chats` dashboard Section 2 (Knowledge Gaps) would benefit enormously from consistent gap reporting. Need: (1) strengthen prompt instructions to always output agent_meta, (2) add eval cases verifying agent_meta is present and structured, (3) validate the extracted JSON more strictly. **Depends on:** chat eval infrastructure, `/admin/chats` dashboard showing that agent_meta data is sparse.

### Email Reply Quality
- [x] **Voice-specific eval suite for email responses** — DONE (v0.24): 10 YAML cases, 7-criterion judge (question_quality, personalization, voice_fidelity, brevity, no_ai_tells, attachment_awareness, no_hallucination), runner with ephemeral objects, Sonnet-as-judge
- [ ] **Admin-specific voice profiles** — Each admin (Garry, Shaudi, Forrest) has a different communication style. Currently all replies use Garry's voice DNA. Build per-admin voice profiles from their edit diffs over time (AdminEditMemoryExtractor already captures admin knowledge). Would need: voice_profile field on User, separate voice section in ResponsePromptBuilder keyed by edited_by admin, enough edit data per admin (~20+ edits) to characterize style. **Context:** v0.24 adds edited_by tracking and admin memory extraction — this is the natural next step once enough admin-specific memories accumulate. **Depends on:** v0.24 multi-admin changes, 20+ edits per non-Garry admin.
- [ ] **Rewrite examples scoped by admin** — `ResponsePromptBuilder#rewrite_examples_section` currently loads the 5 most recent edited responses globally. Should scope to the editing admin's own rewrites so each admin's style reinforces itself. Change: `.where(edited_by: current_admin)` with fallback to global examples if admin has <3 rewrites. **Context:** Currently global examples mix Garry/Shaudi/Forrest editing patterns indiscriminately. Once edited_by tracking ships in v0.24, the data will be available to scope by admin. **Depends on:** v0.24 edited_by tracking, enough edits per admin.
- [ ] **rewrite_examples_section query performance** — The query `UserEmail.where(email_type: "response").where.not(final_body: nil).order(updated_at: :desc).limit(5)` scans the full user_emails table filtered by email_type and final_body presence. No composite index exists. Add `add_index :user_emails, [:email_type, :updated_at], where: "final_body IS NOT NULL"` partial index. **Context:** Table is currently small (<500 response emails). Only matters when it grows to 10k+. Monitor via `EXPLAIN ANALYZE` if response generation slows. **Trigger:** response generation exceeding 500ms on the prompt building step.
- [x] **Welcome email dynamic from-address** — DONE (v1.5.1): Migration adds `approved_by_id` to memberships. `UserMailer#welcome` now uses approving admin's email as from-address (same pattern as response emails). Falls back to Garry Tan for non-garryslist.org admins.

### Email Tooling
- [x] **inbox_responses error path tests** — DONE (v1.5.1): State guards on approve/send_single/skip/regenerate + 10 error path tests
- [ ] **InboxQueue edit-mode tests** — Edit mode (enter/exit, Cmd+Enter submit) is untested
- [x] **Stuck 'sending' email detection** — DONE (v1.5.1): StuckEmailDetector service + StuckEmailRecoveryJob cron (every 5 min). Detects DigestRuns stuck >30m and UserEmails stuck >10m, auto-recovers
- [x] **Status pane in DigestReviewer + InboxQueue** — DONE (v1.5.1): Shared DeliveryTimeline component shows delivery events on sent emails in all three review UIs
- [x] **Async batch email sending** — DONE (v1.5.1): DigestSendJob accepts optional run_id, controller calls perform_later. Frontend polls generation_status for progress
- [x] **Webhook event display for digest/inbox emails** — DONE (v1.5.1): Shared DeliveryTimeline.tsx component renders delivery events on sent emails. Batch-preloaded from EmailEvent (no N+1)
- [ ] **Delivery event caching** — EmailEvent queries for the status pane run on every review page load. Currently fine (admin page, low traffic, small result sets). If the email volume grows significantly or multiple admins use the review UIs simultaneously, consider caching delivery event summaries on UserEmail itself (last_event_type, last_event_at columns) updated by the webhook handler. **Trigger:** when review page load exceeds 500ms.
- [x] **Resend batch API retry** — DONE (v1.5.1): send_chunk! retries transient errors (rate limit, 500) with exponential backoff (2s, 4s, 8s), max 3 attempts
- [ ] **Stuck email alerting** — StuckEmailDetector auto-recovers stuck emails but doesn't alert humans. Add Sentry notification or Slack webhook when stuck emails are detected, so admins know something went wrong even though auto-recovery handled it. **Context:** StuckEmailDetector runs every 5 min via cron and silently fixes issues. Without alerting, production bugs that cause emails to get stuck are invisible until someone manually checks. **Trigger:** any production incident where stuck emails are detected.

### X Thread Posting
- [ ] **P1: Upload media integration test** — `upload_media` controller action (creates ContentMedia, attaches to S3, returns JSON) has no test that exercises actual file attachment. Current tests only check 422 guards (no file, bad content type) and response shape with a stub. Need: test with `fixture_file_upload('test/fixtures/files/test_image.jpg', 'image/jpeg')` that verifies file is attached, `processing_status` is complete, and `public_url` is non-nil. Requires a small test image fixture file. Files: `test/controllers/admin/x_threads_controller_test.rb`, `test/fixtures/files/test_image.jpg` (new).
- [ ] **P1: Fix upload_media content_type crash** — `upload_media` action passes `content_type: file.content_type` to `ContentMedia.create!` but ContentMedia doesn't have a `content_type` column (it uses Active Storage). Every image upload crashes with `ActiveModel::UnknownAttributeError`. Fix: remove `content_type:` from the create call, and read content_type from `cm.file.content_type` in the response. Files: `app/controllers/admin/x_threads_controller.rb` line 118-126. Test documents the bug at `test/controllers/admin/x_threads_controller_test.rb`.
- [ ] **P1: Fix find_by_permaslug NoMethodError** — `find_post_from_params` calls `Post.find_by_permaslug(slug)` but the method is `Post.find_by_slug(slug)`. The `post_url` param path for creating threads crashes with `NoMethodError`. Fix: change to `Post.find_by_slug(slug)`. Files: `app/controllers/admin/x_threads_controller.rb` line 176. Test documents the bug at `test/controllers/admin/x_threads_controller_test.rb`.
- [ ] **P2: Controller rescue for past-time schedule** — `schedule` action calls `@x_thread.schedule!(time)` which raises `ArgumentError: "Cannot schedule in the past"` (model guard at `x_thread.rb:86`), but the controller has no `rescue ArgumentError` so it returns a 500 instead of a clean 422. Fix: add `rescue ArgumentError => e` returning `render json: { error: e.message }, status: :unprocessable_entity`. Files: `app/controllers/admin/x_threads_controller.rb` line 135-141.
- [ ] **P2: Auto-thread on post publish** — When a Post is published, automatically generate an XThread and schedule it for posting (e.g., 1 hour after publish). Removes the manual step of designing + scheduling threads. Add callback/job in `Post#publish!` that creates XThread + `XThreadDesignJob`, auto-schedules after generation completes. Admin can still review/edit before scheduled time. Consider a "thread auto-schedule delay" setting. **Depends on:** X Thread v1 proven reliable with manual posting first.
- [ ] **P3: Dynamic few-shot thread examples** — Load best-performing thread examples from XPost DB instead of hardcoded constants in `get_thread_examples` tool. Requires grouping XPosts by conversation_id, computing per-thread metrics, filtering tweet_2_likes >= 200. Currently hardcoded: Wealth Tax, Mississippi Reading, Bullshit Jobs, YC 2008 threads. **Depends on:** X Thread v1 shipped.
- [ ] **P3: Chunked media upload for videos >5MB** — Add INIT/APPEND/FINALIZE chunked upload flow to `XApiService#upload_media`. V1 only handles simple upload (images <5MB). X API v2 chunked upload: POST /2/media/upload with INIT, APPEND (send chunks), FINALIZE. **Depends on:** X Thread v1 shipped, demand for video tweets.
- [ ] **P3: Drag-to-reorder tweets** — Add drag-and-drop reordering of tweet cards in XThreadDesigner. Would add `@dnd-kit` or similar. Needs `MOVE_TWEET` reducer action + position renumbering on drop. **Depends on:** X Thread v1 shipped, user feedback.
- [ ] **P3: Thread analytics (engagement tracking)** — After posting, periodically fetch engagement metrics (likes, retweets, replies) from X API and store on XThread. Recurring job (hourly for first 48h, then daily). Dashboard on /admin/x_threads showing engagement. Could feed top threads into dynamic few-shot examples. **Depends on:** X Thread v1 shipped, enough posted threads.

### Admin UI
- [x] **Copy buttons for prompt/response** - DONE: Inline `copyTextarea()` JS on all prompt/response textareas in AI Logs tab
- [ ] **React DnD Kanban for story post management** - Kanban board with stories as columns, posts as draggable cards, orphans column. Uses @dnd-kit library. Needs POST /admin/stories/:id/move_post endpoint. ~500 LOC React + ~50 LOC controller. Depends on Part 3 admin stories UI.
- [ ] **DnD story ordering in admin** - Drag-and-drop reordering of stories in admin index. `update_positions` endpoint already exists. Could use @dnd-kit or Stimulus-based Sortable.js.
- [ ] **Story-level OG tags** - Custom Open Graph meta tags for `/stories/:id` pages. Show representative image + story title/TLDR. Use representative post's OG image or generate from it. Fallback to `og-default.png`.
- [ ] **Retry button for error-state media** - Add a "Retry" button on media cards that have `processing_status: :error` (e.g. failed image downloads, 403s from expired URLs). Button should re-enqueue the download/processing job. Applies to both AI-generated images and crawled article images.
- [ ] **ProcessingRuns for email generation** - Wire up WelcomeEmailGenerationJob and DigestEmailGenerationJob to use ProcessingRuns with ProcessingOutcomes, so each generation step (build context, call LLM, format output) is tracked with duration and status. Would enable the admin UI to show real progress instead of just "generating..."
- [ ] **Realtime updates (replace polling)** - Current admin UIs (MembershipReviewer, InboxQueue, AdminBar) poll for status changes. Need a realtime solution — evaluate ActionCable/AnyCable (WebSocket), Turbo Streams over SSE, or Mercure. Key use cases: welcome email generation progress, post generation/reingest status, digest approval workflow.
- [x] **Progress indicator for reingest** - DONE: Enriched generation_status endpoint with step info + ProcessingRun data. AdminBar shows 4-segment progress bar with step labels during reingest.
- [ ] **Bulk actions on pending posts** - Approve/reject multiple posts at once from the pending queue
- [x] **Post preview** - DONE (v0.23.2): Side-by-side preview with debounced auto-save + scroll preservation
- [ ] **React post renderer for live preview** - Replace iframe preview with a React component that renders posts client-side, matching Rails server-side rendering 1:1. This eliminates the save-reload cycle entirely — preview updates instantly on keystroke. Requires: (1) React component that handles markdown, `{{tweet:URL}}`, `{{youtube:URL}}`, `{{pdf:URL}}`, `{{card:URL}}` embeds, TL;DR box, featured image, etc. (2) Playwright visual regression tests comparing React output to Rails output for the same post data, to catch rendering drift. (3) Eventually share this renderer between admin preview and public post display. This is a significant investment but eliminates the biggest UX friction in the editor.
- [ ] **Diff view for regenerate** - Show what changed between old/new content after regeneration
- [x] **Drag-and-drop photo upload** - DONE (v0.23.2): Drag-and-drop images/videos/PDFs into media gallery on admin edit page
- [ ] **Browse unknown failures** - Add a stack/list in admin processing runs view to browse all ProcessingOutcomes with outcome="unknown_failure". These indicate timeout/DB issues mid-write that need investigation.

### News Bias
- [ ] **P2: News Bias Eval Suite** — Build eval test suite for bias analysis prompts following `ApplicantAffinityEval` pattern. Create 8-12 YAML cases with known-bias articles and expected score ranges. Needed to iterate on prompt quality with confidence. Blocked by: V1 being live with enough real analyses to build cases from.
- [ ] **P2: ContentMedia#ai_readable_content** — Add duck-typed `ai_readable_content` to ContentMedia for unified AI text access across media types. Per-type dispatch: photo → `extracted_text` (OCR) || `visual_description`, video → `extracted_text` (Whisper transcript), youtube → `extracted_text` (Supadata transcript), pdf_page → `extracted_text` (Mistral OCR), pdf_chart → `extracted_text` (chart description). Currently each consumer reads different fields directly — post generation misses valuable primary source content when media text isn't surfaced through a canonical method. Pattern established by ContentSource#ai_readable_content in v0.25.3. Depends on: ContentSource#ai_readable_content shipped.
- [ ] **P3: Figure/Entity merging admin action** — Let admins merge duplicate figures/entities ("Gov. Newsom" → "Gavin Newsom"). Blocked by: having enough data to identify duplicates.
- [ ] **P3: Re-extract mentions with updated pipeline** — Run updated Haiku extraction on all existing articles to get comprehensive mentioned_figures + mentioned_entities (not just quoted_sources from backfill). Cost ~$30. Blocked by: V2 shipped.
- [ ] **P3: Link Figures to Person, Entities to Organization** — Admin action to link a Figure to an existing Person record (or Entity to Organization) for cross-feature insights. Optional FKs already in place.
- [ ] **P3: Event Comparison Across Publications** — When 3+ publications cover the same event, compare framing, sourcing, and emphasis side-by-side. Requires event clustering (embedding similarity on article titles within a date window). Highest-value feature from `docs/NEWS_BIAS_PLAN.md`. Depends on: V1 analyses populated across multiple publications.
- [ ] **P3: Historical Bias Trending** — Track publication and writer average bias/quality scores over time. Requires either storing multiple analyses per article (re-analyze periodically) or snapshotting aggregate stats monthly. Depends on: V1 running for 2+ months with consistent data.

### Eval Tests
- [x] **Featured image selection eval test** - DONE: Created `test/evals/cases/post_generation/featured_image_selection.yml` using bundle 10001 (UC Regents SAT)
- [ ] **Story representative image selection evals** - Eval suite testing whether Sonnet picks the best representative thumbnail for a story. YAML cases with story title/TLDR + post list with image descriptions, expected representative_post_id, quality_check judge criteria. Same pattern as `post_generation_eval_test.rb`. Requires real Sonnet calls. Depends on StoryRegenerationService.
- [ ] **Analyze meta.confusion from LLM responses** - Both Phase 1 and Phase 2 have a 'meta' field in their response JSON. Run generator on multiple drafts, collect all meta.confusion feedback, and identify 10 improvements needed for prompts/data. Add 'meta' response to Phase 1 if not already present.
- [x] **Verbatim quote flow evals** - DONE: Added `summarization_eval_test.rb` and verbatim flow tests (stage1_uses_verbatim, stage2_preserves_verbatim, stage1_expands_sections)
- [ ] **P1: Eval cache robustness — prevent caching failed/broken results** — The eval cache (`~/.garryslist_eval_cache/`) blindly caches whatever the runner produces, including results from broken fixture loaders (empty tweet text, nil fields). When a previous run fails mid-generation, stale entries with garbage data persist and poison future runs — even with `EVAL_CACHE=0` if a parallel run re-creates them. **What to fix:** (1) **Validate before caching:** `write_cache` should verify the data is structurally valid before writing (e.g., tweets array is non-empty, all tweets have non-blank `text` fields). Invalid data → skip cache write + log warning. (2) **Cache metadata:** Store `cached_at`, `runner_version`, and `fixture_loader_version` in each cache entry. Reject stale entries from older versions. (3) **Atomic cache writes:** Write to a `.tmp` file then `File.rename` to prevent partial writes from concurrent processes. (4) **Cache health check:** Add `bin/rails eval:cache:verify` rake task that reads all cached entries and validates their structure, deleting any corrupt ones. (5) **Lock-free parallel safety:** Use file-level advisory locks (`File.flock`) so two parallel eval processes don't race on the same cache key. **Context:** This bit us hard during X thread eval development — parallel eval runs re-created bad cache entries between cache clears, causing 2 of 3 evals to error with `NoMethodError: undefined method 'to_nfc' for nil` from nil tweet text. The workaround was `EVAL_CACHE=0` + clearing the cache directory, but this is fragile. **Files:** `test/evals/x_thread_eval_runner.rb` (cache methods), `test/evals/support/eval_cache.rb` (shared cache module), all `*_eval_runner.rb` files that use caching. **Depends on:** nothing — can be done independently.

### Tool Calling Loop
- [ ] **P2: Tool failure resilience in ToolCallingLoop** — `ToolCallingLoop#run_tool_loop` doesn't rescue tool execution errors — if a tool raises, the entire loop crashes. Currently caught by the outer `rescue` in consumer services (e.g., `XThreadDesignerService#design!`), but this means one flaky tool call (e.g., `GrokXSearchTool` hitting a Grok API timeout) kills the entire generation instead of letting the LLM retry or skip. **What to fix:** Add per-tool `rescue => e` in the loop's tool execution block. On error, feed the error message back to the LLM as a tool_result with `is_error: true` so it can retry the tool or try a different approach. Cap retries per tool (e.g., 2 attempts). **Context:** XThreadDesignerService has 7 tools including GrokXSearchTool which calls an external API (Grok). PostResearchService has similar tools. Any of them can raise on network errors, API rate limits, or unexpected response shapes. The fix is generic (in the concern) and benefits all consumers. **Files:** `app/models/concerns/tool_calling_loop.rb` (the `execute_tool` or equivalent method). **Depends on:** nothing.

### Chat Analytics & Agent Intelligence
- [ ] **P1: Admin chat analytics dashboard (`/admin/chats`)** — New admin page with three sections: (1) **Metrics** — total conversations, active users this week, avg messages per conversation, tool usage breakdown, messages per day chart. (2) **Recent chats** — sortable table of most recent conversations with user name, message count, last active, tools used, agent_meta flags. Click-through to read full conversation. (3) **Longest chats (last 7 days)** — conversations ranked by message count, showing user engagement depth. **Why:** We have no visibility into how the chat is being used. 249 users have tried it but we can't see what's working, what's failing, or what content gaps exist. The `agent_meta` telemetry (wished_for, gaps, confused_by) is being saved to metadata but has no UI to surface it. **Context:** ChatConversation already has `message_count` and `updated_at`. ChatMessage has `metadata` JSONB with `tool_calls`, `reasoning_traces`, and `agent_meta`. Queries are straightforward (no new models needed). Admin auth pattern established in other `/admin/*` controllers. Could reuse the React admin table pattern from MembershipReviewer or keep it simple with server-rendered ERB + Turbo. Start with ERB, graduate to React if interactivity demands it. **Files to start with:** New `app/controllers/admin/chats_controller.rb`, new `app/views/admin/chats/index.html.erb`, route in `config/routes.rb`. For agent_meta aggregation: query `ChatMessage.where("metadata->>'agent_meta' IS NOT NULL")` and group by gap type. **Depends on:** Reasoning traces + agent_meta shipping (current branch).

### RAG & Chat
- [ ] **Worthiness-aware RAG** - Use XPost worthiness classification to filter what goes into RAG and/or what SearchKnowledgeTool returns in chat. Prevent low-quality/off-topic content from polluting search results.
- [ ] **Media content in RAG** - Video transcripts, image OCR text, and visual descriptions are stored in ContentMedia but NOT embedded for search. Need to create ContentChunks for media content so it's searchable. Option: add `content_media_id` to ContentChunk, let SearchKnowledgeTool return media objects that the LLM can traverse (e.g., get parent ContentSource, related bundle). Related to PDF/document support below.
- [x] **Hybrid search (tsvector + vector fusion)** - DONE: `ContentChunk.hybrid_search` fuses tsvector keyword search with pgvector cosine similarity via RRF merge. Extracted `filter_published_blog_posts` and `dedup_by_source` helpers. `SearchKnowledgeTool` wired to use `hybrid_search`.
- [x] **Personalized chat search (auto-scope by user interests)** - DONE: `hybrid_search` accepts `user:` param. `apply_interest_boost` uses cached user interest embeddings (1hr TTL) derived from channel preferences, issue positions, and memories. Cosine similarity additive boost (INTEREST_BOOST = 0.003).
- [x] **Tighten RAG distance threshold** - DONE: Added `rag:distances` rake task to analyze distance distributions empirically. Run against production data to determine optimal threshold.
- [ ] **ApplicantAffinityScorer RAG context** — Retrieve GL posts/tweets about applicant's stated issues (housing, crime, etc.) to ground the affinity scoring in actual community positions. Currently uses hardcoded rubric with no GL knowledge context. High-stakes decisions (membership approval) would benefit from evidence-based reasoning.
- [x] **SearchService semantic mode** — DONE: Semantic fallback fires when tsvector returns <3 results. Uses `ContentChunk.search` scoped to blog_post sources, merges by post ID.
- [x] **NewsExplorerTool semantic mode** — DONE: Semantic fallback when keyword search empty AND topic present. Uses `ContentChunk.search` to find articles by vector similarity.

### X Block List Sync
- [x] **Live block list fetch via X API** - `blocklist:sync` rake task pulls blocked accounts from X API. Stores encrypted OAuth tokens, auto-refreshes, streams pages with idempotent upsert. (v0.16.5.0)

### Channels
- [ ] **Add region channels** - Add a `region` channel_type with initial channels: SF, LA, San Diego, Sacramento. Posts should be taggable by region so users can filter by geography.

### Content Ingestion
- [ ] **Revision instructions on stories:regenerate rake task** - Allow `stories:regenerate` to accept revision_instructions via env var. StoryClusteringService already supports `revision_instructions:` param. Wire through: `REVISION_INSTRUCTIONS="focus on housing stories" bin/rails stories:regenerate`.
- [ ] **Non-homepage PagePosition support** - Admin UI for managing positions on pages other than homepage. `page_positions` table supports arbitrary pages via `page` column. Need new page entries in `PagePosition::POSITION_NAMES` and page selector in admin pin flyout.
- [ ] **Archive fallback for paywalled sites** - When Firecrawl fails on paywalled sites (NYTimes, WSJ, etc.), try archive.is or archive.org/web as fallback to get article content
- [x] **YouTube transcript fetching** - DONE: YouTubeTranscriptService via Supadata API. Creates ContentSource with transcript in raw_content. Auto-detected by UrlContentFetcher.
- [x] **PDF/document support** - DONE: PdfExtractionService via Mistral OCR. Extracts text + charts/graphs as ContentMedia. Auto-detected by UrlContentFetcher.

### Developer Experience
- [ ] **Migrate E2E tests to Playwright** - Replace Capybara + Selenium with Playwright for faster execution, better debugging (trace viewer, video recording), and native async/await. Currently 2 system test files. Requires: `npm install @playwright/test`, `playwright.config.ts`, separate test server process, HTTP-level API mocking, new CI job, auth cookie setup.
- [ ] **Hierarchical log indentation** - Track call depth in rake tasks and indent logs accordingly (XPost=0, ContentSource=2, ContentMedia/TweetLink=4, etc.). Use thread-local depth counter or pass through method calls.
- [ ] **Save Opus 4.5 reasoning traces** - Capture and store the extended thinking/reasoning traces from Opus 4.5 during post generation. Would enable debugging LLM decisions, understanding why certain editorial choices were made, and potentially improving prompts based on reasoning patterns.

### Post Display
- [x] **Featured image captions & credits** - DONE: Phase 1 outline now includes `featured_media_caption` with source attribution. Displayed via Post#image_caption.
- [x] **Video max-height constraint** - DONE: Added 70vh max-height CSS safety net for `.prose video, .prose iframe`. InlineMediaRenderer already applies inline max-height.

### Technical Debt
- [ ] **Candidate -> Person/Candidacy migration** - Two chat tools and Race model still use Candidate. ElectionImportService comments about migrating. Clean up to use one representation.
- [ ] **Remove `default_scope` from ContentMedia and ContentBundleItem** - Replace with explicit named scopes (`.alive`, `.positioned`). Move soft-delete filter to `has_many` association scope. Fix 2 raw SQL joins that bypass soft-delete (`application_helper.rb:235`, `parallel_content_processor.rb:126`). 50+ call sites to audit.
- [x] **PostClassification `inherited` flag bug** - DONE: Overrode `channel_ids=` on Post so admin-picked channels get `inherited: false`. AI pipeline classifications preserved.
- [x] **Replace OpenAI embeddings with ZeroEntropy** - CANCELLED: User decided not to pursue this path.
- [x] **Duplicate video transcribe bug** - FIXED: Root cause was `video_transcribe_safely` calling `media.processing_transcription?` which didn't exist (should be `status_processing_transcription?` due to enum prefix). This caused errors to be swallowed, videos not marked complete, and same video re-queued each pass. Fixed by: (1) correcting method name, (2) making VideoTranscriber raise on error instead of returning `:error`, (3) ensuring all `*_safely` methods re-raise for proper ProcessingOutcome tracking.
- [x] **Cleanup TweetIngestionJob dead code** - DONE: Deleted job + tests, removed from queue.rake, updated CLAUDE-EVOLUTION.md pipeline diagram.
- [ ] **API resilience & automatic recovery** - Multiple external APIs (X, Firecrawl, OpenAI Whisper, Anthropic Claude, S3) can fail at any point in the pipeline. Current state: adapter-level retry with exponential backoff, job-level retry (3 attempts), manual resync via BundleResyncJob. Consider: circuit breakers, automatic retry queue for failed items, better status tracking (which step failed), alerting on repeated failures.
- [x] **Concurrency v3: Bundle completeness tracking** - DONE (v0.18.0): ParallelContentProcessor tracks completeness via collect_all_pending_work pattern
- [x] **Concurrency v4: Defer URL crawling & media to parallel I/O** - DONE (v0.18.0): ThreadIngestionService creates placeholders, ParallelContentProcessor handles all I/O in parallel batches. 5-10x speedup on Step 1
- [ ] **Investigate Elmendorf thread expansion** - Research why the full thread by @Elmendorf wasn't properly pulled down for http://localhost:3000/posts/sf-s-permitting-miracle-has-a-name-lurie - thread context may be incomplete
- [x] **Quoted tweet media expansion** - FIXED: XPost.retrieve now detects incomplete expansion data and fetches full tweet from API to get media
- [ ] **Unify ingest/reingest into one idempotent method** - Currently two separate code paths; consider merging into a single idempotent ingestion method that handles both fresh ingest and refresh
- [x] **Better error display for failed posts** - DONE: Full error + backtrace on AI Logs tab, per-outcome errors on Content Debug tab, error summary on generating_failed list page.
- [x] **Full URL processing consolidation** - DONE (v0.18.0): ThreadIngestionService.crawl_url deleted. All URL processing goes through UrlContentFetcher via ParallelContentProcessor.crawl_safely
- [ ] **GIN index on ContentSource.metadata** - Add if tweet_media_pending queries become slow at scale (currently scanning <20 records per bundle)

## Pre-Launch (P2)

### Security Hardening Follow-ups
- [ ] **CSP violation analysis rake task** — `rake csp:report[logfile]` parses Rails logs for `[CSP Violation]` entries, aggregates by directive + blocked-uri, flags unknown domains vs browser extension noise. Critical for eventual transition from report-only to enforced CSP. CspViolationsController (this branch) logs structured JSON tagged `[CSP Violation]`. Thin rake task — file I/O and string parsing only. **Depends on:** CSP violation endpoint (shipped in security hardening branch).
- [ ] **Remove `:unsafe_inline` from CSP and add nonces** — Migrate ~18 inline script files + ~40 inline style files to CSP nonces, remove `:unsafe_inline`, switch to enforced. Rails nonce infra already wired (`csp_meta_tag` in all 4 layouts). Strategy: `nonce: true` on `javascript_tag`/`style_tag`, convert 7 `onclick=` to Stimulus, move inline `<style>` to external CSS. Hotspots: PostHog init (application.html.erb:51), Twitter widget (application.html.erb:64), article tracking (posts/show.html.erb:134). **Depends on:** CSP violation logging (shipped) + csp:report rake task.

### RAG & Post Generation
- [x] **Investigate entity search and RAG as a tool** - DONE: Already investigated and addressed.

### Testing
- [ ] **Expand PostReingestJob tests** - Add tests for 4-step pipeline execution, graceful timeout handling, and status tracking
- [ ] **Rename job thinking_mode test names for accuracy** — `PostRegenerationJobTest` and `PostReingestJobTest` have tests named "default thinking_mode uses STANDARD_TIMEOUT" and "max_thinking uses MAX_THINKING_TIMEOUT" but they only verify the `thinking_mode` kwarg passed to the service constructor — the actual timeout value (15 vs 30 minutes) is never asserted. Either rename to "passes :standard to service" / "passes :max_thinking to service", or add `Timeout` mocking to verify the actual duration. Low risk since the timeout logic is a simple ternary. **Files:** `test/jobs/post_regeneration_job_test.rb:133,156`, `test/jobs/post_reingest_job_test.rb:357,372`.
- [ ] **Test `prior_insights_prompt_section` empty/nil guard** — `PostResearchService#prior_insights_prompt_section` returns `""` when `@prior_insights` is nil, but no explicit test covers this guard clause. Currently covered implicitly by every existing research test (default constructor sets `prior_insights: nil`). Low risk — 1-line guard clause. **File:** `test/services/post_research_service_test.rb`.
- [ ] **Test AdminBar checkbox disabled during generation** — The Opus checkbox has `disabled={isGenerating}` but no test verifies this. If the prop is removed, users could toggle it during generation (harmless but sloppy UX). Existing tests already verify button disabled states during generation, so the pattern is covered elsewhere. **File:** `app/javascript/react/test/AdminBar.test.tsx`.

### Infrastructure
- [ ] **Staging environment** - Set up a proper staging environment (separate Fly.io app + DB) for testing welcome emails, membership flows, and other user-facing features before production. Currently using `test_applicants:generate` with wildcard email forwarding as a stopgap.
- [ ] **Soft delete infrastructure** - Add `deleted_at` to user-owned tables. Create SoftDeletable concern. Required for account deletion.
- [ ] **Delete account feature** - Depends on soft delete. Add to account settings.
- [ ] **Google OAuth setup** - Add production keys, test flow end-to-end
- [ ] **Email delivery (Resend)** - Config + DNS records for transactional email
- [x] **Rate limiting** - rack-attack for chat API (20/min), signups (5/hr)
- [x] **Health check endpoint** - DONE: `GET /health` with DB + Redis checks, Fly.io configured at `/up`
- [x] **Error pages** - DONE: Branded static HTML in `public/` (400, 404, 422, 500)
- [x] **Favicon** - DONE

### Search v2
- [ ] **ContentSources full-text search** - Extend SearchService to search ContentSources (articles, tweets, PDFs) alongside Posts using a UNION query. Requires: new migration adding `search_vector` tsvector column + GIN index + trigger to `content_sources` table (same pattern as posts). Filter to `garrylist_worthy = true OR source_type = 'blog_post'`, exclude `uploaded_image`. Rank separately from Posts (lower weight). Returns mixed results with type badges. **Context:** v1 search (current) only searches published Posts. ContentSources contain the upstream source material (X threads, news articles, PDFs, YouTube transcripts) that feed into posts. Searching these surfaces content that may not have been turned into a post yet. **Depends on:** Search v1 (tsvector on posts) being shipped first.
- [ ] **Trigram typo tolerance** - Add `pg_trgm` extension + GIN trigram index on `posts.title` (and `content_sources.title` if v2 sources are done). When tsvector returns <3 results, fall back to `similarity(title, query) > 0.3` to catch misspellings like "houing" → "housing". **Context:** tsvector stemming handles morphological variants (`houses`→`housing`) but not true typos. pg_trgm compares character n-grams so it catches transpositions, missing characters, etc. Low effort (one migration + ~15 lines in SearchService). **Depends on:** Search v1.
- [x] **Cmd+K keyboard shortcut** - DONE: Global `Cmd+K` / `Ctrl+K` listener in search_controller.js with 7 Vitest tests
- [ ] **Search result highlighting** - Bold matched terms in search result snippets using `ts_headline()` Postgres function. Requires passing the tsquery to `ts_headline(content, query, 'StartSel=<mark>, StopSel=</mark>')` and rendering the result as safe HTML. **Context:** Improves scan-ability of results. Standard UX pattern (Google, Algolia all do this). **Depends on:** Search v1.
- [ ] **Search analytics** - Track search queries (what users search for, click-through rates, zero-result queries). Store in a `search_queries` table with `query`, `result_count`, `clicked_result_id`, `user_id` (nullable), `created_at`. Use zero-result queries to identify content gaps. **Context:** Useful for understanding what users want to find. Can inform editorial priorities. **Depends on:** Search v1.
- [ ] **Faceted search** - Add filters to search results page: by date range, by channel/topic, by content type (post vs source). Implement as query params (`/search?q=housing&channel=yimby&since=2026-01-01`). **Context:** Only valuable after content volume grows. Over-engineered for v1. **Depends on:** Search v1 + potentially ContentSources search.

## Post-Launch (P3)

### Security Hardening Follow-ups
- [ ] **Social auth OAuth state parameters (X, LinkedIn)** — Add state parameter validation to X and LinkedIn OAuth flows in `social_auth_controller.rb`. Same CSRF fix as Google OAuth (SecureRandom.hex(32) stored in session, secure_compare on callback) but lower priority since these are social verification flows, not login. **Depends on:** nothing.

- [ ] **God class decomposition** - Several services exceed 900 lines and would benefit from extraction:
  - PostPromptBuilder (1,326 lines): Extract LinkedArticleFormatter, TweetCatalogBuilder, MediaCatalogBuilder
  - PostResearchService (1,235 lines): Extract ResearchPromptBuilder, ResearchToolDefinitions, ResearchToolExecutor
  - ThreadIngestionService (1,076 lines): Extract QuoteTweetProcessor, UrlPlaceholderCreator, TweetDataHelpers
  - ContentMediaProcessor (949 lines): Extract TweetMediaHandler, ArticleImageSelector, MediaDownloader
- [ ] **Email digests** - Daily/weekly personalized summary
- [ ] **Analytics (PostHog)** - Product analytics
- [ ] **Spam protection** - Honeypot or Cloudflare Turnstile
- [ ] **Sentry error tracking** - Error monitoring
- [ ] **Download my data** - GDPR/CCPA export
- [ ] **Full phase checkpointing** - Resume Phase 2 if Phase 1 succeeded (avoids re-running research on regeneration failures)
- [ ] **Monitor for >200k token docs** - Build multi-step summarizer if docs exceeding token limit become frequent
- [ ] **Dependency injection refactor** - Inject dependencies instead of direct instantiation in services for better testability
- [ ] **Serve modern image formats (WebP/AVIF) with format negotiation** - WebP is ~30% smaller than JPEG at equivalent quality; AVIF is ~50% smaller. Requires browser `Accept` header detection or `<picture>` element with `<source>` fallbacks. Biggest remaining image optimization win after web variants.

## Future Work

### Photo & Image Selection Intelligence
- [ ] **Affinity-aware image selection** - When selecting featured images and inline media, consider the affinity scores of sources. Pick flattering photos of people/orgs with high affinity scores (allies). Pick unflattering photos of people/orgs with negative affinity (opponents). Don't use logos or promotional images from opposition groups unless dunking on them. Consider:
  - Source affinity score (-100 to +100)
  - Organization affinity (is this a friendly or hostile org?)
  - Visual context (protest signs, facial expressions, setting)
  - Image origin (don't promote opponent branding/logos)
  - Editorial intent (does this image support or undermine our thesis?)

### Personalized Feed
- [ ] **User interest matching** - Learn user's political interests from chat interactions
- [ ] **Feed ranking algorithm** - Rank posts by relevance to user's interests + location
- [ ] **AI-curated digest** - Daily/weekly personalized summary of what matters to each user

### Admin UI Consistency
- [ ] **MembershipReviewer "Sent" tab** — Members has To Review / Skipped / All but no explicit Sent tab. Sent items vanish from "To Review" and only appear in "All". Adding a dedicated Sent tab would match the Inbox and Digest reviewer UIs. Start in `app/javascript/react/MembershipReviewer.tsx` line 1051 (tab definitions) and line 566 (filtering logic). Client-side only — no server changes needed.
- [ ] **Server-rendered inbox show view markdown** — `app/views/admin/inbox/show.html.erb` lines 22 and 28 display `message.body` with `white-space: pre-wrap` (raw text). Should use the existing `markdown()` helper from `ApplicationHelper` (line 62). Low priority — the React inbox is the primary UI; this ERB view is the fallback.

### Web Search Enhancements
- [x] **P1: Web search in applicant affinity scoring** — DONE (PR #168, v1.6.2.0): Add `search_web` as a tool in `ApplicantAffinityScorer` so the LLM can verify applicant claims and surface context. When an applicant says "I ran for city council in District 4" or "I co-founded [org name]", the scorer currently guesses from training data. Web search would verify: did they actually win? Is that org aligned or opposed? What's their public track record? **What:** Add WebSearchService as a tool in the scorer's tool definitions (same pattern as PostResearchService). Rate limit to 2-3 searches per applicant to keep costs low (~$0.018/applicant max). Store raw results in the scoring response for admin review. **Why:** High-stakes decisions (membership approval) benefit from evidence-based reasoning. A 30-second web search can catch misrepresentations or surface red flags that training data misses. **Context:** `ApplicantAffinityScorer` already uses an agentic loop with tools (`search_knowledge`). Adding `search_web` follows the exact same pattern. The scorer prompt already asks for evidence-based reasoning — web search gives it real evidence. **Files:** `app/services/applicant_affinity_scorer.rb` (add tool definition + executor), `config/constants.yml` (add `max_searches_per_applicant`). **Depends on:** WebSearchService v1 shipped (done), aggressive web search in post research shipped (this PR).
- [x] **P1: Web search in email replies** — DONE (PR #168, v1.6.2.0): Add `search_web` as a tool in `ResponsePromptBuilder` / email reply generation so the reply agent can answer questions with current information. When a user emails back asking "what happened with SB 423?", the reply agent currently has only RAG + user memories. Web search would let it answer with current, citable info — same quality as the chat experience. **What:** Add WebSearchService as a tool in the email response generation pipeline. Rate limit to 2 searches per reply. Include web results in the response context. **Why:** Users already get web-search-powered answers in chat. Email replies should match that quality. Without it, email replies to substantive questions are weaker than chat answers about the same topic. **Context:** `ChatResponderService` already has WebSearchTool integrated (chat). The email reply pipeline uses `ResponsePromptBuilder` which builds context from memories + RAG but has no web search. The pattern is proven — just needs to be wired into the email path. **Files:** `app/services/response_prompt_builder.rb` or the service that orchestrates email reply generation, `config/constants.yml` (add `max_searches_per_reply`). **Depends on:** WebSearchService v1 shipped (done), evaluating web search quality in chat for a few weeks.
- [ ] **P2: Enrich Exa query with post body/TLDR context** — Currently SourceFinder sends only the admin's query string to Exa. If `suggested_searches` + admin editing proves insufficient (Exa returns too-generic articles), explore appending TLDR or key entity names to the Exa query for better relevance. Risk: could narrow results too much or confuse Exa's keyword matching. **How to evaluate:** After shipping suggested_searches, review 10-20 real searches — if >50% return mostly off-topic articles despite good queries, this is worth pursuing. **Where to start:** `PostSourceFinderService#search!` line 38 — augment the `query:` param passed to `@exa.search`. Consider extracting named entities from post body via a lightweight NLP pass or LLM call. **Depends on:** SourceFinder v2 shipping and getting real usage data.
- [ ] **On-demand RAG ingestion from web search results** — When WebSearchService returns results during post research, optionally crawl them via FirecrawlService and persist as ContentSource + ContentChunk records. This would build up the knowledge base over time from successful web searches, reducing future reliance on live web queries. **What:** After `execute_search_web` returns results, queue a background job that: (1) checks if each result URL already exists in ContentSource, (2) crawls new URLs via FirecrawlService, (3) creates ContentSource + ContentChunks for successful crawls. **Why:** Currently web search results are ephemeral — they appear in the article but don't enrich the RAG corpus. Persisting them means the next article on the same topic can find them via search_knowledge instead of needing another web search. **Context:** WebSearchService returns `{ url:, title:, content: }` per result. ContentSource already handles articles. ThreadIngestionService shows the pattern for creating sources from external content. The key design decision is whether to ingest during the post generation pipeline (adds latency) or queue for background processing (results available for future, not current article). **Depends on:** WebSearchService v1 shipping, evaluating web search result quality in production for a few weeks.

### Attribution Improvement
- [x] **Generation cites Related Context sources** - FIXED: Added mandatory citation instruction to post_prompt_builder.rb. Eval test verified.
- [ ] **Two-tier attribution in prompt** - Explicitly tell LLM which sources have full content vs. just URLs
- [ ] **Admin review flags** - Show warnings in admin UI for posts citing un-crawled sources

## Completed

### Dead Code Cleanup
- [x] **Remove dead homepage chat widget** - Deleted chat_controller.js, chat_modal_controller.js, home_chat_controller (Ruby + JS), widget partial, home_v1 view, and associated routes/tests. The homepage chat widget was unused — live chat is React-based (`ChatApp.tsx`). The P0 `marked` importmap bug was moot since the widget was dead code.

### Smart Content Summarization (v0.14.3)
- [x] **ContentSummarizer verbatim tags** - Summaries now use `{{verbatim: "..."}}` tags to preserve quotable content (anecdotes, stats, quotes)
- [x] **10k word threshold** - Lowered from 20k to 10k words for summarization trigger
- [x] **200k token truncation** - Hard limit with Sentry alerting for oversized docs
- [x] **Post generation uses summaries** - Phase 1 & 2 use generated_summary with verbatim tags when available
- [x] **DRY extractions** - Created SourceStatistics, PostGenerationPromptGuides concerns, MediaJsonFormatter service
- [x] **Error classification** - Transient vs permanent errors in PostGenerationService/PostRegenerationService
- [x] **Config centralization** - Added post_generation settings to constants.yml (thresholds, timeouts, limits)
- [x] **ResearchFailedError** - PostResearchService now raises explicit error instead of returning stub outline

### Admin & Reingest (v0.12)
- [x] **ContentBundleReingestService** - In-place content refresh without deleting objects
- [x] **Post model methods** - Refactored regenerate!/reingest! as model methods
- [x] **AJAX slug management** - Turbo Streams for add/delete/set-primary with animations
- [x] **Orphaned bundle repair** - Reingest creates missing ContentBundleItems automatically
- [x] **Prompt/response textarea styling** - Smaller font, tighter padding, 2x height
- [x] **Chiclet vertical alignment** - Fixed flexbox centering in channel multiselect
- [x] **Source XPost display** - Show root tweet prominently on admin edit page

### Infrastructure (v0.11)
- [x] **Permaslugs** - Old URLs preserved when posts are regenerated with new slugs
- [x] **3-state classification** - worthy/not_worthy/unclear with PostWorthinessEvaluator
- [x] **Video transcription** - Whisper API with ffmpeg for large files
- [x] **Error recovery system** - Status tracking, retry logic, recovery rake tasks

### Media Processing (v0.10)
- [x] ContentMedia model, S3 upload, Image OCR
- [x] Smart image selection via LLM
- [x] Article og:image download and OCR
- [x] Video preview/thumbnail extraction - Downloads video thumbnails as separate ContentMedia, linked via `video.thumbnail`

### Post Generation & Admin (v0.11.1)
- [x] **Archive/reject workflow** - Posts can be archived (from published) or rejected (from draft). Unreject moves back to draft.
- [x] **Generation prompt/response storage** - Posts now store the LLM prompt and response used to generate them
- [x] **Article structured headers eval** - Eval test for long-form articles requiring 2-3 markdown headers
- [x] **X API verbose logging** - All API calls now log input/output for debugging long pagination fetches
- [x] **Twitter embed styling** - Fixed margins, wrapped in p tags for natural prose spacing
- [x] **Blog post typography** - Increased body text to 18px for readability

### Homepage Chat & Address Handling (v0.8.1)
- [x] **Fix 2nd message data loss during signup** - Message now sent in background while modal open, response rendered after signup completes
- [x] **Cross streets support** - SetAddressTool now handles "Cumberland & Dolores" style inputs
- [x] **International addresses** - Gracefully handles non-US addresses (stores location without district info)
- [x] **Bold question in greeting** - First message now asks ONE bold question for address only
- [x] **X API Sync Improvements** - Backfill media, test with new tweets
- [x] **Content Enhancements** - Article thumbnails, freshness scoring

### Twitter Archive Import (v0.7.2)
- [x] Politics filter (LLM classification)
- [x] Import tweets.js + note-tweet.js (4,155 tweets)
- [x] Thread enrichment via X API (82% have conversation_id)
- [x] Quote tweet fetching via X API
- [x] URL crawling (535 URLs)
- [x] Media import to S3 (834 files)
- [x] Article og:image download (113 images)
- [x] OCR on images (~675 processed)
- [x] Build ContentBundles (625 bundles)
- [x] Export seeds to `db/seeds/garrytan_tweets/`
- [x] Make pipeline reusable for any account (parameterized username/user_id)

### Performance Caching (v0.16)
- [x] **Homepage fragment caching with precompute job** - Russian Doll fragment caching with background precompute job
- [x] **Post page caching** - Fragment cached post pages with invalidation on content/comment changes

### v0.7.1
- [x] LLM-powered personalized feed
- [x] User profile integration
- [x] Smart caching (1-hour per-user)

### v0.7.0
- [x] Homepage chat widget
- [x] Passwordless onboarding
- [x] Gated signup flow
