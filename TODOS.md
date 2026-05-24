# TODOs

Tracked tasks and future work for Garry's List. Organized by feature area, with priority tags (P0-P3) on each item.

## Multi-Tenancy & Newsroom Scoping

- [ ] **P1: StoriesController cross-newsroom post writes** — `add_post`, `remove_post`, `set_representative` all call `Post.find(params[:post_id])` with no newsroom check. An admin scoped to Newsroom B can supply a Newsroom A post_id and attach/detach it from a story. Fix: add newsroom scope verification after find, same pattern as PostsController#set_post. **Files:** `app/controllers/admin/stories_controller.rb` (lines 198, 211, 225). **Effort:** S.
- [ ] **P1: PostVersionsController missing newsroom guard** — `set_post` finds posts globally without verifying the admin's current newsroom. A Newsroom B admin can view/restore version history for any Newsroom A post by guessing its slug. Fix: add `posts_scope.exists?(id: @post.id)` check, same as PostsController. **Files:** `app/controllers/admin/post_versions_controller.rb` (lines 62-66). **Effort:** S.
- [ ] **P2: StoriesController unscoped suggested posts** — `load_suggested_posts` and `fallback_suggested_posts` query `Post.published` without newsroom scope, surfacing cross-newsroom posts in the story editor sidebar. **Files:** `app/controllers/admin/stories_controller.rb` (lines 328, 347, 363). **Effort:** S.
- [ ] **P2: BundleMergeGroupsController unscoped post queries** — `search_candidates` returns `Post.pending_review` from all newsrooms, and `add_posts` uses `Post.where(id:)` without newsroom filter. **Files:** `app/controllers/admin/bundle_merge_groups_controller.rb` (lines 73, 112). **Effort:** S.
- [ ] **P2: DigestsController unscoped embeddable posts** — `@embeddable_posts` in digest editor shows `Post.published` from all newsrooms. A Newsroom B admin sees Newsroom A posts in the embed picker. **Files:** `app/controllers/admin/digests_controller.rb` (lines 19-24). **Effort:** S.
- [ ] **P3: BaseController nav counts not newsroom-scoped** — `set_nav_counts` cache counts `Post.pending_review.count` etc. globally. Nav badges leak cross-newsroom operational state. Cache key should include newsroom_id. **Files:** `app/controllers/admin/base_controller.rb` (lines 51-56). **Effort:** S.
- [ ] **P3: TakedownsController unscoped post lookup** — Takedown workflow reaches posts via `ContentBundle` IDs without newsroom scoping. Low severity (indirect, read-only). **Files:** `app/controllers/admin/takedowns_controller.rb` (line 21). **Effort:** S.
- [ ] **P3: Current.newsroom leak guard in test setup** — `Authorizable#policy` reads `Current.newsroom` to build policies. If Current isn't cleaned between requests (thread pool reuse), a policy could scope to the wrong newsroom. Rails middleware resets Current per-request, but a test assertion that `Current.newsroom` is nil at test start would catch regressions. **Files:** `test/test_helper.rb`. **Effort:** XS.

## Writer Workshop & Editorial Quality

- [ ] **P0: `/writer-workshop` skill — structured editorial review** — Three-pass workshop that takes a draft from "generated" to "publish-ready." Pass 1: paragraph-by-paragraph (writing quality, AI slop detection, inline fact-check). Pass 2: section-by-section (structure, transitions, pacing, does each section earn its place). Pass 3: whole-piece (headline vs body, thesis clarity, arc, audience, voice, publish-readiness score 1-10). Interactive at every step via AskUserQuestion. Persists workshop report to `~/.garryslist/writer-plans/`. Pure skill-file work, no new Rails code — uses existing MCP tools (`view_draft`, `search_evidence`, `create_edit_plan`). **Design doc:** [docs/designs/WRITER_WORKSHOP_SKILL.md](docs/designs/WRITER_WORKSHOP_SKILL.md). **Effort:** M (CC: ~30 min). **Depends on:** `search_evidence` MCP tool (shipped on `garrytan/gl-mcp-server` branch).

## Content Pipeline & Post Generation

- [x] **~~P0: Download and transcribe TikTok/Instagram Reels/Threads videos via yt-dlp + Whisper~~** — DONE (v1.21.0.0): `SocialMediaVideoDownloader` with domain whitelist + Open3 array args + timeout. Integrated into `UrlContentFetcher#fetch_social_media`. yt-dlp added to Dockerfile.
- [x] **~~P1: Story Finder → Story-targeted scanning~~** — DONE (v1.24.0.0): Story Finder now runs story-targeted Exa searches, clusters by story relevance, one-click draft post creation from clusters. Daily cron for top 5 active stories. Admin "Scan Story" button. Developing/Stale badges on index.
- [x] **~~P0: Post Gen 2.0 — Agentic writer chat~~** — DONE (v1.26.0.0): Writer Chat split-view editor with Sonnet plan agent + Opus execution. 9 PostWriterTools, PostWriterJob, WriterChat.tsx, EVAL_TIER=agent (6/6 pass). Plan → Approve → Execute → Review pipeline.
- [ ] **P1: Context Extraction Pipeline** — Analyze 3-5 best-performing posts per article type → synthesize context instructions automatically. Currently context instructions are hand-written in the migration. This pipeline would: (1) select top posts by engagement/quality metrics per type, (2) extract structural patterns (intro style, evidence usage, closing pattern, tone), (3) synthesize into updated `context_instructions` text, (4) admin review before saving. **Files:** New `ContextExtractionService`, rake task `contexts:extract`. **Depends on:** Contexts Overhaul shipped + batch reclassify run (need classified posts as input). **Effort:** L.
- [ ] **P1: Story Finder → Story assignment** — Let admins assign a cluster directly to an existing Story from the Story Finder page (dropdown or typeahead on each cluster card). Currently clusters generate standalone posts — linking them to Stories requires a separate admin step. **Files:** `_cluster_card.html.erb` (add assign UI), `admin/stories_controller.rb` (add assign endpoint), `NewsScanCluster` (add `story_id` column). **Effort:** M. **Depends on:** Story Finder top-level page shipped.
- [ ] **P2: Migrate NewsScanClusteringService to Groq** — Replace Sonnet with Groq for 4x speed, 50x cost savings. Same ClusterBriefingTool schema. **Effort:** M.
- [ ] **P2: Admin dashboard zero-result rate comparison** — Once `metadata.pre_optimization_query` accumulates (~2 weeks), add admin panel showing hit rate for LLM-simplified vs deterministic queries and before/after zero-result rate trend. Proves feature ROI. **Depends on:** LLM query optimization PR shipped + 2 weeks of production data. **Files:** `app/controllers/admin/captain_controller.rb`, `app/views/admin/captain/show.html.erb`, `CaptainApiLog` scopes. **Effort:** M.
- [ ] **P2: Auto fact-check for X pipeline posts** — Add `AutoFactCheckable` to `ProcessJob` so X-pipeline posts also get auto fact-checked and rich draft-ready emails. Infrastructure already exists (`AutoFactCheckable` concern, `notify: true` on `FactCheckJob`). Cost: ~$3 per fact-check per post.
- [ ] **P2: Archive fallback for paywalled sites** — When Firecrawl fails on paywalled sites, try archive.is or archive.org/web as fallback.
- [ ] **P2: Image workshop parallel generation** — Generate 2-4 images simultaneously instead of sequentially. Reduces wall-clock time from ~60s to ~15-30s. Requires testing OpenAI API rate limits for concurrent calls. **Depends on:** Image workshop v1 shipped (v1.27.12.0) + rate limit testing. **Effort:** M.
- [ ] **P2: PostWriterAgentService detached working copy** — The tool-calling loop in `PostWriterAgentService#execute_edit` wraps a 30-120s LLM session in a DB transaction to get rollback semantics (if body unchanged, roll back intermediate title/subtitle writes). This pins a PgBouncer backend the entire time. The right fix is making tools operate on an in-memory draft hash (or a PostVersion draft row) instead of the live post row, then flush to the real post in one `update!` on success. Snapshot/restore on the live row is NOT equivalent (no crash safety, visible intermediate state, extra lock_version bumps, callback side effects). `limits_concurrency: 1` per post bounds the blast radius but doesn't eliminate it. **Files:** `app/services/post_writer_agent_service.rb`, `app/services/post_writer_execution_tools/base_tool.rb` (tools use `update_all` with `lock_version`). **Effort:** M. **Depends on:** Understanding the full set of tools and what state they mutate.
- [ ] **P2: PostReingestJob resumable steps via ActiveJob::Continuable** — PostReingestJob runs 10-30 minutes on a single SolidQueue worker thread. ActiveJob::Continuable (Rails 8.1) would let it yield between steps (process URLs → discover → parallel IO → regenerate), freeing the thread for other jobs between steps. This is about thread utilization, not DB connections (the with_connection fixes in this PR handle that). Needs Continuable support fully wired up in SolidQueue first. **Files:** `app/jobs/post_reingest_job.rb`. **Effort:** M. **Depends on:** Rails 8.1 Continuable + SolidQueue support.
- [ ] **P3: Image workshop style presets** — Predefined style modifiers ("editorial illustration," "photojournalistic," "atmospheric surrealism," "data visualization," "portrait") as prompt prefixes selectable via `style` parameter on WorkshopImageTool. `ImageGenerationService` already prepends a style prompt — this makes it selectable. **Files:** `workshop_image_tool.rb` (add `style` param + STYLE_PRESETS constant). **Effort:** S. **Depends on:** Image workshop v1 shipped (v1.27.12.0).
- [x] ~~**P3: Wire ImageWorkshopGrid into WriterChat tabs**~~ — **Completed:** v1.27.12.0 (2026-03-26)
- [x] ~~**P3: Replace DraftPreview with preview_fragment iframe**~~ — preview_fragment endpoint exists, DraftPreview kept as fallback for non-workshop mode. **Completed:** v1.27.12.0 (2026-03-26)
- [ ] **P3: Non-homepage PagePosition support** — Admin UI for managing positions on pages other than homepage.
- [ ] **P3: On-demand RAG ingestion from web search results** — Crawl + persist web search results as ContentSource + ContentChunks.
- [ ] **P3: Chunk parameter versioning for lazy rechunking** — The lazy rechunking optimization (24h freshness window) assumes that recently-created chunks are correct. If chunking logic changes (chunk size, overlap, embedding model), old chunks won't get re-processed until the 24h window expires. Add a `chunking_version` integer to ContentChunk (or hash of chunking params) to invalidate stale chunks when logic changes. **Depends on:** Post gen timing PR landing first. **Effort:** S.
- [ ] **P3: ProcessingRun timing data retention** — Investigate whether old ProcessingRun rows are pruned. Each run now stores ~20 timing keys in metadata JSONB (~1-2KB). If no existing cleanup job, consider adding a TTL-based pruning task. **Effort:** XS.

## X Thread Posting

- [ ] **P1: Auto-thread on post publish** — When a Post is published, automatically generate an XThread and schedule it. Add callback/job in `Post#publish!` that creates XThread + `XThreadDesignJob`, auto-schedules after generation completes. Admin can still review/edit before scheduled time. **Depends on:** X Thread v1 proven reliable with manual posting first.
- [ ] **P1: Dynamic few-shot thread examples** — Load best-performing thread examples from XPost DB instead of hardcoded constants in `get_thread_examples` tool. Requires grouping XPosts by conversation_id, computing per-thread metrics. **Depends on:** X Thread v1 shipped.
- [ ] **P1: Org voice (separate from personal voice)** — Add org-level WritingVoice (e.g. @garryslist institutional voice) that lives on a specific user's voice profile but is flagged as org. XThreadDesignerService `also_post_to_org` should use org voice for the cross-post instead of deep_dup. **Depends on:** Per-account voice profiles shipped.
- [ ] **P1: Org cross-post content adaptation** — When cross-posting to @garryslist via `also_post_to_org`, regenerate thread with org-appropriate framing instead of copying personal thread verbatim (`tweets.deep_dup`). Currently the org thread gets @garrytan-specific language and first-person references. Needs org voice profile in prompt builder + async regeneration before posting. **Files:** `app/controllers/admin/x_threads_controller.rb:221-228` (the `deep_dup` site), `app/services/x_thread_designer_service.rb`. **Depends on:** Per-account voice profiles shipped.
- [x] **~~P2: Chunked media upload for videos >5MB~~** — DONE (v1.21.1.0): `XApiService#upload_media` splits files >5MB into 5MB chunks with incrementing `segment_index` in APPEND calls. Single segment for small files. Increased read timeout to 120s for video uploads.
- [ ] **P3: Thread analytics (engagement tracking)** — Fetch engagement metrics from X API post-posting. Dashboard on /admin/x_threads. **Depends on:** enough posted threads.
- [ ] **P3: Centralized AtomScorer/AtomSelector** — Score content "powerfulness" as first-class concept. **Depends on:** usage data to validate scoring.
- [ ] **P3: Drop post_to_org + org_* columns from x_threads** — Cleanup migration after multi-thread per post ships. Remove `post_to_org`, `org_root_tweet_id`, `org_posted_at`, `org_status`, `org_last_error`. **Depends on:** Multi-thread per post shipped.
- [ ] **P3: Pagination on by_post endpoint** — Not needed until a post has 50+ threads (unlikely in practice).
- [ ] **P3: Retry-all button for failed threads** — Retry every failed thread at once from AdminBar instead of one at a time. Currently each failed thread has its own Retry button via `retry_post` endpoint. Add a "Retry All" button that iterates failed threads and calls `retry_post` for each. **Files:** `AdminBar.tsx` (XThreadStatusSection), `x_threads_controller.rb` (may want a bulk endpoint).
- [ ] **P3: Retry count limit in UI** — `XThread.error_count` already tracks failures. Show the count in the UI and consider disabling retry after N failures (e.g., 5) to prevent infinite retry loops on permanently broken tokens. **Files:** `AdminBar.tsx`, `XThreadDesigner.tsx` (failed state sections).
- [ ] **P3: Expanded error display for failed threads** — Replace tooltip-only error display on AdminBar "Failed" badge with expand/collapse error details. Thread Designer already shows full error text; AdminBar only shows it as a tooltip title attribute. **Files:** `AdminBar.tsx` (XThreadStatusSection, ~line 805).

## Email System

- [ ] **P1: Outreach reminder timer (24-48h auto-follow-up)** — Cron job that auto-generates follow-up drafts for v2 applicants who haven't replied within a configurable window (24-48h). Currently admins must manually click "Follow Up" for each applicant. Needs: cron job scanning outreach conversations where last outbound was >N hours ago with no inbound reply, config for timing window (Setting or admin UI), FeatureFlag gate, and rate limiting to avoid batch-generating hundreds of drafts at once. Draft goes to "generated" status for admin review — never auto-sends. **Files:** New `OutreachReminderJob`, `OutreachStepService` (add `check_reminders!`), cron config. **Effort:** M. **Depends on:** Auto-generate guard fix (this PR) must land first so the timer doesn't conflict with the useEffect.
- [ ] **P1: Rewrite examples scoped by admin** — `ResponsePromptBuilder#rewrite_examples_section` loads 5 most recent edited responses globally. Should scope to editing admin's own rewrites (`.where(edited_by: current_admin)` with fallback to global if <3 rewrites). **Depends on:** enough edits per admin.
- [ ] **P1: Email open tracking via logo beacon** — Add a per-email tracking pixel at the bottom of digest/welcome emails (use the logo image). Records open events in `LinkClick` with a special `short_link` for the beacon. Note: open tracking is increasingly unreliable (Apple MPP, proxy prefetching) — treat as supplementary signal, not primary metric. **Effort:** M. **Depends on:** gli.st link tracking shipped (v1.15.0.0).
- [ ] **P1: EventMailer link shortening** — EventMailer uses static HTML templates (not the `body_to_html` pipeline), so `shorten_email_urls` doesn't apply. Needs a separate integration approach — either post-process the rendered HTML or add shortening directly to the ERB templates. **Effort:** M. **Depends on:** gli.st link tracking shipped (v1.15.0.0).
- [ ] **P1: X post short URLs (6-char codes)** — Generate 6-char short URLs for posts shared on X. `ShortLink.for_url(url, source: "x_post")` with `generate_code(length: 6)`. Wire into X thread posting pipeline. **Effort:** S. **Depends on:** gli.st link tracking shipped (v1.15.0.0).
- [ ] **P1: Admin sharing dialog with short URLs** — Admin can generate short URLs for manual sharing (copy to clipboard). Small UI in admin post actions. `source: "manual"`. **Effort:** S.
- [ ] **P1: Link click analytics dashboard** — Admin dashboard showing clicks by link, by user, by email. Aggregated stats in `/admin/links`. **Effort:** M. **Depends on:** gli.st link tracking shipped (v1.15.0.0), enough click data.
- [ ] **P2: Political Operator Score (continuous expertise scoring)** — Replace the heuristic `compute_expertise_level` (novice/engaged/operator) with a continuous 0-10 score computed by Llama during memory tool calls. Score stored on UserPoliticalProfile, updated incrementally as we learn more about the user. Drives digest tone (already wired via `expertise_level` in DigestContextBuilder → DigestPromptBuilder), plus chat context and admin panel display. Current heuristic uses profile completeness + essays + digest count — fine for now but can't distinguish "filled out a form" from "actually understands California politics." LLM scoring can assess real political sophistication from essay content, chat conversations, and reply quality. **Files:** `UserPoliticalProfile` (add `political_operator_score` column), memory tool calls, new `PoliticalOperatorScorerService`. **Depends on:** Llama integration for memory tools, enough user data to validate scoring accuracy.
- [ ] **P2: Custom batch emails** — Extend DigestRun with `targeting_criteria` JSONB for sending to cross-sections of users.
- [ ] **P2: Confidence-based auto-send** — Auto-send simple replies scoring >0.9 on eval criteria. **Depends on:** response evals baseline.
- [ ] **P2: Phantom email detection (LLM-as-judge)** — Users sometimes reply from alternate email addresses or CC other people. When a reply comes from an unknown address or has CC'd recipients, use an LLM judge to classify: (a) same person, different email → link as phantom email to their account, or (b) genuinely different person → keep as separate contact. Currently `default_to` prefers `user.email_address` over `reply.from_email` (v1.22.2.0), but alternate emails are not linked to accounts. **Files:** New `PhantomEmailDetectorService`, `User` (add `has_many :phantom_emails`), `UserReply` (check `from_email` against user's known addresses). **Effort:** M. **Depends on:** enough cases of alternate-email replies to validate accuracy.
- [ ] **P2: rewrite_examples_section query performance** — Add partial index on `[:email_type, :updated_at] WHERE final_body IS NOT NULL`. **Trigger:** response generation >500ms.
- [ ] **P2: Stuck email alerting (Sentry, no auto-recovery)** — After removing StuckEmailDetector, add a simple cron job that fires a Sentry warning when any email has been stuck in `generating` for >30 min. No auto-recovery, just notification. Prevents the "discovered 2,865 failures 2 hours later" scenario from the April 2026 worker restart incident. **Files:** New job + `config/recurring.yml` entry. **Effort:** S. **Depends on:** None (StuckEmailDetector removed).
- [ ] **P2: Delivery event caching** — Cache delivery event summaries on UserEmail itself. **Trigger:** review page load >500ms.
- [ ] **P3: Per-email voice override in DigestReviewer** — Allow individual email regeneration with a different voice than the run's default. Currently voice is per-run (`digest_runs.writing_voice_id`). Would require passing `writing_voice_id` to regenerate endpoint and forwarding to `DigestWriterService`. **Files:** `DigestReviewer.tsx`, `digests_controller.rb`, `digest_writer_service.rb`.
- [ ] **P2: Drop the `event_email_runs` table** — Follow-up to the EventEmailRun → GenericEmailRun consolidation (PR #927). After the consolidation PR ships and runs cleanly in production for one release cycle, drop the table: `drop_table :event_email_runs`, drop FK + column on `user_emails.event_email_run_id`, drop the temporary `generic_email_runs.legacy_event_email_run_id` traceability column. Then remove the dual-table query in `EmailRunRecipientResolver#already_sent_user_ids` (the raw-SQL legacy join). **Why deferred:** dual-deploy safety — keeping the table read-free in production for a cycle gives a rollback path. **Files:** new migration, `app/services/email_run_recipient_resolver.rb`, `docs/schema/engagement_and_email.md`. **Effort:** S. **Depends on:** PR #927 shipped + one release cycle clean.
- [ ] **P3: GenericEmailRun error handling parity with DigestRun** — Move improved `mark_failed!` from DigestRun override into shared `BatchRunLifecycle` concern so GenericEmailRun gets actionable error reporting (`error_message` + `failed_count` columns). Replaces the old EventEmailRun version of this TODO (model deleted in PR #927). **Files:** New migration, `batch_run_lifecycle.rb`, `generic_email_run.rb`, `generic_email_run_test.rb`. **Effort:** S. **Depends on:** PR #xxx (fix weekly digest error state) landing first.
- [ ] **P3: CSV export for /admin/email_stats** — Download button for mailer engagement stats as CSV. `respond_to` with `format.csv`. **Effort:** S. **Depends on:** email_stats page shipped.
- [ ] **P3: Push notifications for user interests** — Web push when new content matches user topics. Requires service worker + VAPID keys.
- [ ] **P3: Follow-up emails from chat context** — Personalized re-engagement emails referencing chat history + new content.
- [ ] **P3: DRY up eval YAML banned-opener patterns** — 17 files in `test/evals/cases/digest_email/` share identical AI-tell/self-correction exclusion patterns (~12 lines each). Extract to a shared `_shared_patterns.yml` that the eval runner merges into each case's `body_excludes`. Currently works fine with copy-paste; do this when the pattern list grows or new eval cases are added frequently. **Files:** `test/evals/digest_email_eval_runner.rb#load_all_cases`, `test/evals/cases/digest_email/*.yml`.

## Chat & RAG

- [ ] **P2: Writer Chat speed — remaining optimizations** — Two remaining wins: (1) Deduplicate system prompt + tool content — draft/outline/research are in both the system prompt and `view_*` tools, bloating later turns (~12-15K tokens per tool call), (2) Explore parallel tool execution for multi-tool responses. **Files:** `chat_responder_service.rb` (dedup context), `tool_calling_loop.rb` (parallel). **Effort:** M.
- [ ] **P2: Agent meta prompt reliability** — Strengthen prompt instructions to always output agent_meta, add eval cases, validate JSON more strictly. **Depends on:** `/admin/chats` showing sparse data.
- [ ] **P2: ApplicantAffinityScorer RAG context** — Retrieve GL posts/tweets about applicant's stated issues to ground scoring in actual community positions.
- [ ] **P2: Captain backfill for existing URL-only articles** — Rake task `captain:backfill` to find ContentSources with `paywall_blocked: true` + Captain-supported domains, fetch full content, ingest to RAG. Rate-limited. ~50 LOC. **Depends on:** Ship 1 in production, prod data confirming paywall-blocked records worth upgrading.
- [ ] **P2: Captain dataset routing per channel** — Map channel types (issue, region, politician) to relevant Captain dataset groups instead of one-size-fits-all. E.g., Bay Area channels → bay_area datasets, state-level → california, national policy → national. Uses `CaptainService::DATASET_GROUPS`. **Depends on:** per-dataset hit rate data from `/admin/captain`. **Effort:** M.
- [ ] **P2: Captain query quality model** — Train a lightweight classifier to predict whether a query will return results before sending it to Captain. Uses CaptainApiLog data (query text → result_count > 0). Saves budget by skipping queries predicted to return zero results. **Depends on:** 30+ days of CaptainApiLog data. **Effort:** L.
- [ ] **P2: Worthiness-aware RAG** — Use XPost worthiness classification to filter what goes into RAG. Prevent low-quality content from polluting search results.
- [ ] **P2: Media content in RAG** — Create ContentChunks for video transcripts, image OCR text. Add `content_media_id` to ContentChunk.
- [ ] **P3: Analyze meta.confusion from LLM responses** — Collect meta.confusion from Phase 1/2, identify prompt improvements.

## Odo Workbench & Voice

- [ ] **P1: Extract shared MultiProviderSearchService** — `PostSourceFinderService`, `WriterArticleDiscoveryService`, and `NewsScanService` share 60%+ identical patterns: parallel `Concurrent::Promises` futures, URL dedup via `normalize_url`, result normalization, wall timeouts, and fallback enrichment. Extract a shared concern or base class for the parallel-search-dedup-enrich pipeline. ~200 LOC refactor across 3-4 files. **Files:** `app/services/post_source_finder_service.rb`, `app/services/writer_article_discovery_service.rb`, `app/services/news_scan_service.rb`. **Effort:** M. **Depends on:** Rich article discovery PR shipped (v1.18.0.0).
- [ ] **P1: Auto-resolve voice from X account chain** — When a post's root content source is from an X account (e.g., @garrytan), auto-set `writing_voice_id` to that X account's linked User's primary WritingVoice during Quick generation. Chain: Post → content_bundle → root_content_source → XPost → x_account → SocialConnection → User → `WritingVoice.primary_for(user)`. **Why:** Makes Quick generation use the right voice without admin intervention. Currently defaults to `primary_for(author)` which works for single-author but breaks when multiple authors have voices. **Files:** `app/services/concerns/post_generation_core.rb` (`save_voice_and_context_defaults!`), needs SocialConnection → User mapping confirmed. **Effort:** S-M. **Depends on:** Voice/context selection PR shipped + SocialConnection → User mapping confirmed.
- [ ] **P1: Content-based dedup for article discovery** — Hash first 200 chars of scraped content to catch cross-posts and syndication dupes (same article on multiple sites). Currently dedup is URL-only — syndicated content with different URLs appears as separate results. **Effort:** S. **Depends on:** Smart discovery PR shipped.
- [ ] **P2: Iterative venue loading ("Load 5 more" / "Grab all")** — Per-venue buttons in discovery UI with time estimates. Desktop notification or email when extended crawl completes. Currently capped at 5 scrapes per venue; prolific writers (200+ essays) need the full corpus. **Effort:** M. **Depends on:** Smart discovery PR shipped + venue crawl working in production.

## Video Gen

- [x] **~~P1: Script editing before Mosaic submission~~** — DONE (v1.21.1.0): `review_script` state pauses pipeline for admin review. Editable textarea + number fields for `script_prompt`/`num_clips`/`target_duration`. Save and Submit to Mosaic buttons with loading states.
- [x] **~~P1: Auto-generate videos from @garrytan tweets~~** — DONE (v1.21.1.0): Behind `auto_video_gen` feature flag. ProcessJob creates VideoGen for worthy @garrytan tweets with video media, reuses existing ContentMedia. Pipeline runs to `review_script` and pauses.
- [x] **~~P1: Post to X from VideoGen~~** — DONE (v1.21.1.0): "Post to X" button creates draft XThread with output clips as ContentMedia (one tweet per clip), redirects to XThread designer.
- [x] **~~P1: Bug fixes — dedup, credits check, timeout, JSON parsing, partial clips~~** — DONE (v1.21.1.0): MosaicSubmitService dedup guard + credits check. Transcription timeout scaled by duration. JsonExtractor concern (balanced brace matching). ClipDownloadService partial failure tracking.
- [ ] **P1: Reframe tile for vertical video** — Add Reframe tile to Mosaic agent chain (after Clips, before Captions) for 9:16 vertical format. Verify tile handles multiple clip inputs correctly. Agent template already supports this via `ignore_nodes`. Needs new `use_reframe` boolean on VideoGen + node_id in credentials. **Effort:** S.
- [ ] **P2: Mosaic credit cost tracking** — Add `ApiUsageLog` tracking for Mosaic API calls (credits consumed per run). `MosaicApiService#get_credits` before/after comparison. Dashboard integration. **Effort:** S.
- [ ] **P2: Multi-format output** — Support landscape + vertical + square outputs from single Mosaic run. Depends on Reframe tile confirmation. **Effort:** M.

## Admin UI

- [ ] **P1: Desktop/email notifications for long-running admin tasks** — Web Notifications API (push) or admin email when async tasks complete (discovery, voice synthesis, post generation). Eliminates spinner-staring for operations >30s. **Effort:** M-L. **Depends on:** At least one async workflow >30s in production (venue crawl qualifies).
- [ ] **P1: Convert remaining ~44 admin view files to local_time helpers** — Phase 1 converted the 12 highest-traffic admin pages. Remaining files still use `.strftime()` and `time_ago_in_words()` with raw UTC timestamps. Convert to `admin_datetime()`, `admin_date()`, `admin_short_datetime()`, `admin_time()`, and `local_time_ago()` helpers. **Files:** All `app/views/admin/**/*.html.erb` not already converted.
- [ ] **P1: Convert 3 admin mailer templates to Pacific Time** — Admin mailer templates (server-rendered, no JS) need `.in_time_zone("Pacific Time (US & Canada)")` instead of `local_time` gem. **Files:** Admin mailer ERB templates.
- [ ] **P2: Profile `admin_rating` performance in production** — `User#admin_rating` loads all rated notes into Ruby and iterates. For users with many notes this could be slow. SQL `SUM(CASE WHEN...)` would be faster but harder to maintain. The `loaded?` check mitigates N+1 case. Monitor after launch — if p99 of `admin_rating` exceeds 10ms, switch to SQL aggregate. **Depends on:** v1.10.2.0 shipping and generating real usage data.
- [ ] **P2: Retry button for error-state media** — Re-enqueue download/processing job for media with `processing_status: :error`.
- [ ] **P2: Diff view for regenerate** — Show what changed between old/new content after regeneration.
- [ ] **P2: Bulk actions on pending posts** — Approve/reject multiple posts at once from pending queue.
- [ ] **P3: Dedup dashboard metrics — cost savings estimate** — Show estimated "$Y saved" alongside merge counts. Currently shows merges per day by confirmation method (v1.28.5.0). Missing: estimated savings ($2/post Opus cost). **Effort:** S.
- [ ] **P2: Fact-check diff: Design A upgrade (Track Changes)** — Character-level inline highlights with margin notes, like Google Docs suggestions. Position data infrastructure is ready (`offset` + `length` in `annotate_positions`). Would require wrapping body text in `<mark>` spans and scroll-synced margin popovers. ~80 LOC ERB + 40 LOC JS. See `docs/designs/FACT_CHECK_ALTERNATIVES.md` for full design spec. **Depends on:** V1 diff view shipped and validated.
- [ ] **P2: Fact-check diff: Fuzzy position matching** — If V1 exact `String#index` matching has low hit rate (many items in "Unlocated" section), add Levenshtein/substring matching with a confidence threshold to reduce false positives while avoiding wrong-line placement. Measure hit rate from production fact-check runs first. **Depends on:** V1 diff view shipped, production data showing hit rate.
- [ ] **P3: Extract reusable admin drawer Stimulus controller** — Story Finder adds drawer toggle/overlay/scroll-lock logic directly into `story_composer_controller.js`. If a second admin page needs a mobile drawer, extract a generic `drawer_controller.js` that handles open/close/overlay/scroll-lock and let page-specific controllers compose with it. Currently YAGNI — only Story Finder uses this pattern. **Files:** `app/javascript/controllers/story_composer_controller.js`.
- [ ] **P3: Funnel date-range picker** — Replace the fixed 24h/7d/30d/90d tabs with a calendar date-range selector (start date + end date). The `funnel_snapshots` table already stores daily rows, so the controller just needs `FunnelSnapshot.where(date: start..end)` instead of `totals_for(days)`. Enables arbitrary analysis windows and week-over-week comparison. **Files:** `app/controllers/admin/dashboard_controller.rb`, `app/views/admin/dashboard/index.html.erb`. **Depends on:** enough backfilled snapshot data to be useful.
- [ ] **P3: React DnD Kanban for story post management** — Kanban board with stories as columns, posts as cards. ~500 LOC React + ~50 LOC controller.
- [ ] **P3: DnD story ordering in admin** — Drag-and-drop reordering of stories in admin index.
- [ ] **P3: Story-level OG tags** — Custom Open Graph meta tags for `/stories/:id` pages.
- [ ] **P3: React post renderer for live preview** — Replace iframe preview with client-side React component. Instant keystroke preview.
- [ ] **P3: Browse unknown failures** — Admin view for ProcessingOutcomes with outcome="unknown_failure".
- [ ] **P3: Realtime updates (replace polling)** — ActionCable/SSE for reviewer UIs (MembershipReviewer, InboxQueue, DigestReviewer). Currently polling detail endpoint for status transitions (generating→generated, sending→sent) + refetching counts after actions. Push-based updates would eliminate polling entirely. Cable.yml configured but no channels built. **Depends on:** Server-side filtering migration shipped and stable.
- [ ] **P3: Shared useServerList hook** — Extract common fetch-with-params pattern (filter/search/page state, debounced search, page reset on filter change) from MembershipReviewer, InboxQueue, DigestReviewer into a shared hook. Currently inlined ~15 lines per component. **Trigger:** A 4th reviewer-style UI is needed. **Files:** `app/javascript/react/shared/useServerList.ts`.
- [ ] **P3: Server-rendered inbox show view markdown** — Replace `pre-wrap` with `markdown()` helper in ERB fallback view.
- [ ] **P3: Consolidate Spinner component across remaining React files** — `Spinner` (SVG loading indicator) is now shared in `app/javascript/react/shared/AdminButtons.tsx`, but 4 other files still have local copies: `ChatApp.tsx`, `HighlighterModal.tsx`, `PendingReviewWidget.tsx`, `VideoThumbnailSelector.tsx`. Import from `shared/AdminButtons` instead. Each is a 6-line SVG — low-effort DRY cleanup. **Files:** The 4 files above + `shared/AdminButtons.tsx` (already exported).

## Search

- [ ] **P2: ContentSources full-text search** — Extend SearchService to search articles, tweets, PDFs alongside Posts. Needs tsvector + GIN index on content_sources.
- [ ] **P2: Trigram typo tolerance** — `pg_trgm` + GIN trigram index for "houing" -> "housing" fallback. One migration + ~15 lines.
- [ ] **P2: Search result highlighting** — `ts_headline()` with `<mark>` tags for matched terms.
- [ ] **P3: Search analytics** — Track queries, click-throughs, zero-result queries.
- [ ] **P3: Faceted search** — Filters by date, channel, content type.

## Security

- [x] **P1: Device banning** — ~~Extend ip_blocks pattern to block by device_id.~~ Shipped: DeviceBlock model + Rack::Attack enforcement + admin CRUD. See v1.25.3.0.
- [x] **P1: Identity blocks (name/email blocklist)** — Admin-editable name/email blocklist. Matching registrations auto-block user + device + IP. Affinity score set to 0 for blocked matches. Unified `/admin/blocks` page. See v1.25.3.0.
- [ ] **P1: IPQualityScore IP reputation at signup** — Call IPQS API on registration to detect VPN/proxy/TOR/datacenter/bot IPs. Store fraud_score + flags in `signup_metadata`. Flag suspicious signups for admin review. Wire IPQS fraud_score into daily IP block report as auto-suggested blocks for IPs scoring >85. Catches bot farms and residential proxy abuse that IP matching alone misses. Free tier = 1K lookups/mo, $99/mo for 5K. **API docs:** https://www.ipqualityscore.com/documentation/proxy-detection-api/overview **Files:** New `IpReputationService`, call from `ApplicationController#build_signup_metadata` or async via job. Store in `signup_metadata[:ip_reputation]`. **Depends on:** IPQS account + API key.
- [ ] **P1: Async server-side LLM name validation via after_commit job** — Currently `NameValidationService.validate` is called only from JS (client-side gate). Users with JS disabled or who bypass the client gate can submit names like "Abraham Lincoln" unchecked. Add an `after_commit` callback on User that enqueues an async job calling `NameValidationService.validate(name)` when `name` changes. On failure → set `name_flagged = true` with the LLM reason. This avoids adding ~500ms latency to the signup request. The fast-path checks (`single_name?`, `non_latin_name?`) already run in the `before_save` callback. **Files:** `app/models/user.rb` (add after_commit), new `NameValidationJob`, `app/services/name_validation_service.rb` (already exists). **Depends on:** Haiku API key configured in production.
- [ ] **P1: Enforce CSP (flip report_only=false)** — Review Sentry CSP violation events for ~1 week, fix any legitimate violations, then enforce. **Depends on:** Sentry CSP capture (shipped in security hardening PR).
- [ ] **P1: Sentry source-map upload pipeline** — Production JS stack traces are minified gibberish today. Sentry `@sentry/react` is initialized in `app/javascript/react/shared/sentryInit.ts` but only `dsn` and `environment` are set — no `release`, no `dist` — so even uploaded maps wouldn't symbolicate. Required scope: (1) BuildKit `--secret SENTRY_AUTH_TOKEN` so the Dockerfile RUN step actually receives it (Fly `fly secrets set` is runtime-only, doesn't reach `docker build`); (2) inject `release` (commit SHA from env) + `dist` into `sentryInit.ts`; (3) add `@sentry/cli` to package.json devDependencies; (4) `SENTRY_ORG` + `SENTRY_PROJECT` env wiring; (5) esbuild `--sourcemap=external` so `//# sourceMappingURL=...` comments don't ship in the served `.js`; (6) Dockerfile step that uploads then deletes `app/assets/builds/*.map`; (7) staging verification (trigger a React error, confirm Sentry shows `ChatApp.tsx:142`-style frames). **Files:** `package.json`, `Dockerfile`, `app/javascript/react/shared/sentryInit.ts`, `app/helpers/application_helper.rb` (release meta tag), `.github/workflows/*` if CI-side upload. **Depends on:** asset-leak-fix PR shipped first (no .map files are leaking anymore, so we can plumb upload at our own pace). **Effort:** L (~1 day).
- [ ] **P3: Verify `app/javascript/utils/draft_annotations.js` is not double-served** — Codex flagged during asset-leak-fix review that this file may be BOTH importmap-pinned AND esbuild-bundled into `app/assets/builds`. One path is likely dead. Verify which, remove the other. **Files:** `config/importmap.rb`, `package.json`. **Effort:** S.
- [ ] **P3: Move raw-served JS out of `app/javascript/`** — Today `app/javascript/` is on the Propshaft load path and mixes raw-served files (`application.js`, `admin.js`, `controllers/`, `lib/`) with bundler inputs (`react/**`, `test_mocks/`). The asset-leak-fix middleware handles this safely but a cleaner architecture is: move raw-served JS to `app/assets/javascripts/` and reserve `app/javascript/` for esbuild input only. Touches every importmap pin. **Files:** `app/javascript/**`, `config/importmap.rb`. **Effort:** L. **Depends on:** test coverage strong enough to catch importmap breakage.
- [x] **~~P2: CSP violation analysis rake task~~** — Superseded by Sentry capture in `CspViolationsController`. Violations now go to Sentry as searchable events instead of ephemeral Rails logs.
- [ ] **P2: Remove unsafe_inline from CSP + add nonces** — Migrate ~18 inline scripts + ~40 inline styles. **Depends on:** CSP enforcement.
- [x] **~~P1: Host header validation~~** — DONE (security hardening PR): `config.hosts` enabled in production + staging with garryslist.org, *.garryslist.org, gli.st. Health check `/up` excluded.

### Membership Review
- [ ] **Stale data detection on MembershipReviewer tab switch** — When two admins review the same applicant, or a background rescore updates the draft, tab content can become stale. Fix: re-fetch detail on tab switch and diff against local state; show "Content updated" toast if changed. **Files:** `app/javascript/react/MembershipReviewer.tsx`. **Effort:** S. **Depends on:** Tab-based outreach UI shipped.
- [ ] **Batch outreach generation** — Generate first outreach email for N applicants at once. Queue + progress bar. Critical for re-engaging thousands of lapsed signups. **Files:** New `BatchOutreachGenerateJob`, controller endpoint, React batch progress UI. **Effort:** M. **Depends on:** Dynamic outreach v2 shipped.
- [ ] **Conversation analytics dashboard** — Which questions yield richest responses, avg exchanges to approval, field fill rates. Enables recursive self-improving prompts. **Files:** New admin view, aggregation queries over `extracted_profile_data` + `user_emails` + `user_replies`. **Effort:** M. **Depends on:** Dynamic outreach v2 shipped + enough conversation data.
- [ ] **Re-engagement campaign for lapsed applicants** — Proactive outreach to users who started signup but never completed application. Uses batch outreach generation. Migration in v1.24.5+ upgraded 2,294 empty v1 drafts to v2, so these users will now see the lightweight v2 form on return. **Files:** Rake task to identify lapsed users, `OutreachStepService` entry point. **Effort:** M. **Depends on:** Batch outreach generation.
- [ ] **ActionCable subscription in MembershipReviewer** — Replace polling with push-based updates via `MembershipOutreachChannel`. Channel exists, frontend subscription not wired yet. **Files:** `MembershipReviewer.tsx` (add useOutreachChannel hook), `package.json` (add `@rails/actioncable`). **Effort:** S. **Depends on:** Dynamic outreach v2 shipped.
- [x] **Pre-fetch adjacent applicants** — Shipped in v1.21. `useAdjacentPreFetch` hook pre-fetches N+1/N-1 for instant j/k navigation.
- [x] **Help overlay (`?` shortcut)** — Shipped in v1.21. `HelpOverlay.tsx` with version-aware shortcut display.
- [ ] **P3: Undo toast for queue/skip actions** — 5-second window to revert queue or skip with one click. Requires un-approve mechanism (revert email status from approved to generated) and list re-insertion at correct position. Useful for fast keyboard workflows where muscle memory causes accidental queues. **Effort:** M. **Depends on:** batch queue shipped (v1.21).
- [ ] **ResizablePanes for outreach editor** — Drag handle between response pane and editor. Min heights 100px/200px. Desktop-only admin tool. **Files:** New `ResizablePanes.tsx` component, `MembershipReviewer.tsx`. **Effort:** S.

## Fact-Check

- [ ] **P2: Perplexity in other pipelines** — Use PerplexityService in PostResearchService and chat tools for grounded fact-checking beyond the evidence blast. Perplexity now proven in source finder (v1.15). **Effort:** M.
- [ ] **P2: Perplexity result caching by claim hash** — Cache PerplexityService.verify_claim results by claim text hash to avoid re-querying identical claims across re-runs. Short TTL (24h). **Effort:** S.

## Voice System

- [ ] **P3/S: Dedup voice_guide vs voice_dna identity overlap** — `garry_voice_guide()` and the 9 identity dimensions in `voice_dna` overlap on concepts like "names names", "punchy", "vulnerability through personal stake". The voice_guide was written before the identity dimensions existed. Audit both, remove duplicated guidance from voice_guide, and keep identity-level content in voice_dna only. **Files:** `app/services/concerns/garry_voice_concern.rb` (both methods). **Effort:** S. **Depends on:** v1.23.0 shipped with identity dimensions.

## News Bias & Attribution

- [ ] **P2: Two-tier attribution in prompt** — Tell LLM which sources have full content vs. just URLs.
- [ ] **P2: Admin review flags** — Warnings for posts citing un-crawled sources.
- [ ] **P3: Figure/Entity merging admin action** — Let admins merge duplicate figures. **Depends on:** enough data.
- [ ] **P3: Re-extract mentions with updated pipeline** — Haiku extraction on existing articles. ~$30. **Depends on:** V2 shipped.
- [ ] **P3: Link Figures to Person, Entities to Organization** — Admin action for cross-feature insights.
- [ ] **P3: Event Comparison Across Publications** — Side-by-side framing comparison. **Depends on:** event clustering, V1 data.
- [ ] **P3: Historical Bias Trending** — Publication bias/quality scores over time. **Depends on:** V1 running 2+ months.
- [ ] **P3: Migrate advocacy_organizations to DB-backed admin UI** — Currently hardcoded in `config/constants.yml` under `source_audit.advocacy_organizations`. Move to a DB table (e.g., `advocacy_organizations` with domain, name, lean columns) with an admin CRUD interface at `/admin/advocacy_organizations`. Lets admins add/edit/remove orgs without a deploy. Used by `AppConstants.advocacy_org_for_url` (shared lookup consumed by ResearchBriefingConcern and SourceAuditService). **Effort:** M. **Depends on:** v1.21.1 shipped with YAML-based advocacy flagging.

## Infrastructure & Technical Debt

- [ ] **P2: Consider Redis ActionCable adapter** — Currently using SolidCable (database adapter, deliberate choice). Revisit if SolidCable polling latency becomes insufficient for real-time features (MembershipReviewer push updates, InboxQueue polling replacement). Redis infrastructure already provisioned (v1.17.0.0). One-line change in `cable.yml`. **Effort:** S.
- [ ] **P2: Job Worker Telemetry Dashboard** — Use Redis (already in main) to track SolidQueue job workers at 1-minute or 5-minute increments. Store worker count, queue depths, and job durations. Run a daily report that graphs utilization and sends admins a "Job Worker Report" email. Alert if jobs are consistently timing out or all queues are full — signals we need to increase workers. **Why:** VoiceEvalJob runs 5-40 minutes, VoiceLabGenerationJob 15-45 seconds, SynthesizeVoiceJob ~60 seconds. Without telemetry we have no visibility into whether workers are saturated. **Files:** New `JobTelemetryService`, new `JobTelemetryReportJob` (daily cron), Redis keys for worker snapshots, admin dashboard view at `/admin/job_telemetry`. **Depends on:** Redis configured in production (done).
- [ ] **P2: ProcessingRuns for email generation** — Wire WelcomeEmailGenerationJob + DigestEmailGenerationJob to use ProcessingRuns for step-by-step progress tracking.
- [ ] **P2: Candidate -> Person/Candidacy migration** — Two chat tools and Race model still use Candidate. Clean up to one representation.
- [ ] **P2: Remove default_scope from ContentMedia and ContentBundleItem** — Replace with explicit named scopes. 50+ call sites to audit.
- [x] **~~P3: Dynamic CRON_KEY support in CronRunnable~~** — DONE (v1.26.2.0): Added `cron_task_key` method override to CronRunnable. DigestGenerationJob uses it to write `daily-digest-generation` and `weekly-digest-generation` as separate CronLog keys.
- [ ] **P3: S3 lifecycle policy for `chat-exports/` prefix** — CSV exports accumulate in S3 indefinitely. Add a 30-day auto-delete lifecycle rule to the bucket. Low urgency (CSVs are small, ~KB each) but good hygiene.
- [ ] **P3: Shared HTTP retry concern** — Extract common retry-with-exponential-backoff pattern from PerplexityService, WebSearchService, GrokSearchService into a reusable concern. ~40 LOC. **Effort:** S.
- [ ] **P3: GIN index on ContentSource.metadata** — Add when tweet_media_pending queries slow down.
- [ ] **P3: God class decomposition** — PostPromptBuilder (1,667 LOC, partially addressed by Odo PR 1), PostResearchService (1,992 LOC), ThreadIngestionService (1,076 LOC), ContentMediaProcessor (949 LOC). See `docs/designs/ODO_WORKBENCH_TODOS.md` for PPB decomposition details.
- [ ] **P3: Save Opus reasoning traces** — Capture extended thinking during post generation.
- [x] **P3: PostHog proxy analytics comparison** — Superseded: PostHog removed entirely in the Ahoy migration (PR #907). No longer relevant.
- [ ] **P3: Google OAuth setup** — Add production keys, test flow end-to-end.
- [ ] **P3: Soft delete infrastructure** — Add `deleted_at` to user-owned tables. Required for account deletion.
- [ ] **P3: Delete account feature** — Depends on soft delete.
- [ ] **P3: Spam protection** — Honeypot or Cloudflare Turnstile. Consider layering with IPQS IP reputation (see Security section).

## Testing & Developer Experience

- [x] **~~P0: Evals Overhaul Phase 2-4~~** — CANCELLED (v1.24.0.0): Voice × Context × Persona eval matrix was DOA — doesn't improve product. Replaced by Contexts Overhaul (8-type taxonomy, rich context instructions, ContextClassifierService). See `docs/archived/2026-03-12-EVALS-OVERHAUL.md`.
- [ ] **P1: JS tests for UI loading state fixes** — Vitest/Stimulus tests for loading states in AdminBar.tsx, VideoThumbnailSelector.tsx, media_actions_controller.js, pin_button_controller.js.
- [ ] **P1: Story representative image selection evals** — Eval suite for representative thumbnail selection. YAML cases + Sonnet-as-judge.
- [ ] **P1: News Bias Eval Suite** — 8-12 YAML cases with known-bias articles and expected score ranges. **Depends on:** V1 live with data.
- [ ] **P1: Extract BaseEvalRunner from FactCheckEvalRunner + SourceFinderEvalRunner** — Both runners share ~60% identical code: YAML loading, cache key generation, expectation evaluation loop, judge invocation, verbose logging. Extract shared infra into `test/evals/base_eval_runner.rb`. Each suite overrides: `SUITE_NAME`, `PROMPT_SOURCE_FILES`, `run_service` (the actual LLM call), and expectation type handlers. **Context:** Decided during source finder eval review (plan decision 5B) to copy-then-extract. Both runners now exist and work — the patterns are clear for extraction. **Files:** `test/evals/base_eval_runner.rb` (new), refactor `fact_check_eval_runner.rb` + `source_finder_eval_runner.rb` to inherit. **Depends on:** Both eval suites stable in CI.
- [ ] **P3: Add Playwright E2E to CI** — Add `e2e` job to `.github/workflows/ci.yml` once local E2E is stable. Needs `npx playwright install chromium --with-deps`, separate test DB (`garryslist_e2e_test`), HTML report artifact upload. `playwright.config.ts` already has CI-aware settings (`retries`, `reuseExistingServer`). **Blocked by:** Playwright E2E setup shipped and stable locally for ~1 week.
- [ ] **P3: Expand E2E to admin approval + payment flows** — Next highest-value E2E flows: admin approves membership -> welcome email, admin approves post -> appears on homepage, Stripe checkout -> membership activates. Extend `TestSupportController` with `POST /test/session` for fast admin auth bypass. **Blocked by:** Playwright E2E setup shipped.
- [ ] **P3: Hierarchical log indentation** — Thread-local depth counter for rake task logs.

## React Infrastructure

- [x] **~~P3: Wire ReactMountErrorBoundary to Sentry~~** — Done in v1.27.8.0. `@sentry/react` initialized via meta tag DSN, `componentDidCatch` now calls `Sentry.captureException` with component stack. **Completed:** v1.27.8.0 (2026-03-23)
- [ ] **P3: Consider migrating modal React components to shared mount utility** — VideoThumbnailSelector, HighlighterModal, and UserNotesWidget use a create-container/destroy-on-close pattern that differs from the page-mount lifecycle in `mountReactComponent`. Evaluate whether the utility can be extended with a `mountReactModal` helper or if their existing cleanup-on-close pattern is sufficient. **Files:** `app/javascript/react/VideoThumbnailSelector.tsx`, `app/javascript/react/HighlighterModal.tsx`, `app/javascript/react/shared/UserNotesWidget.tsx`.

### Member Retention
- [ ] **Per-signal WAU breakdown** — Add drill-down showing which engagement signals drive WAU (e.g., "80 read articles, 45 chatted, 12 RSVPed"). Helps identify which features drive retention vs. which are dead weight. Data already exists — just a GROUP BY on the same 5 queries in `RetentionService#wau_user_ids`. Current schema stores flat `wau_user_ids` array; adding breakdown would mean either a schema change (JSONB column with per-signal ID sets) or re-querying on demand. Better as a separate admin detail view rather than cluttering the cohort matrix. **Depends on:** Retention MVP shipped.

### Embed System
- [ ] **Apply EmbedRegistry to `markdown_with_chat_embeds`** — Same DRY refactor as `markdown_with_embeds`, ~30 min. Chat embeds currently use the old copy-paste extraction pattern. **Files:** `app/helpers/application_helper.rb` (chat embed method). **Depends on:** EmbedRegistry shipped (v1.18.0.0).
- [ ] **Thread-aware tweet rendering** — Show "1/N" badge for tweets that are part of threads. Uses `ContentSource.conversation_id` and `parent_content_source_id` to detect thread membership. **Files:** `app/services/tweet_embed_renderer.rb` (`render_tweet_aside`). **Depends on:** Three-tier rendering shipped (v1.18.0.0).

## Pipeline Resilience

- [ ] **P3: Make ProcessJob post-save + xpost-linkage transactional** — Refactor ProcessJob/PostGenerationService boundary so post save (PostGenerationService line 52) and xpost linkage (ProcessJob line 340) happen in a single DB transaction. Currently a crash between these creates an orphan (post exists, xpost.post_id is nil). Recovery fixes shipped add resilience, but the underlying race window remains. Three approaches: (A) pass xpost into PostGenerationService, (B) pre-create post in ProcessJob and pass it in, (C) after_commit callback. Each is 50-100 LOC touching the generation pipeline core. **Files:** `app/jobs/process_job.rb`, `app/services/post_generation_service.rb`. **Context:** Post #1119 was the first observed instance of this failure mode.

## Memory & Privacy

- [ ] **P3: User memory audit/deletion UI** — Users cannot see or delete memories stored about them. Grace had no way to know a memory existed until the chatbot surfaced it. Add a `/settings/memories` page showing all active memories with delete buttons. **Context:** Cross-user memory attribution bug (fixed in this branch) created a memory on Grace's profile from Forrest's email. Even with the fix, users should be able to review and remove any memory. **Files:** New view under settings, `UserMemory` model already has `active` scope and `supersede_with!`.
- [ ] **P3: Audit existing misattributed memories from email replies** — One-time scan of `UserMemory` records with `source_context: "user_reply:*"` to find cases where `user_reply.from_email` doesn't match `user_reply.user.email_address`. These are memories attributed to the wrong user before the sender attribution fix. **Context:** The bug was in `ResendWebhooksController` — third-party replies to a thread got `user_id` of the original recipient. Any `user_reply` where `from_email ≠ user.email_address` may have misattributed memories. **Start:** `UserReply.joins(:user).where("user_replies.from_email != users.email_address")` then check associated memories.

## Post-Launch

- [ ] **P2: Refactor InboxQueue.tsx** — 2,288-line file with 30+ `isReminderMode` checks and dual draft systems. Extract `useDraftState` hook (consolidates activeDraft/reminderDraft/effectiveDraft logic), `useConversationPolling` hook (separates poll side-effect), `ReminderDraftSection` component (reminder-specific editor + action bar), and `DraftActionsBar` component (shared button logic). The `draftDefaults` dep bug was a symptom of this complexity. **Context:** PR review flagged this as a growing concern. Do before the next major inbox feature to prevent similar bugs. **Files:** `app/javascript/react/InboxQueue.tsx`, new files in same directory for extracted hooks/components.
- [ ] **P3: Download my data** — GDPR/CCPA export.
- [ ] **P3: Full phase checkpointing** — Resume Phase 2 if Phase 1 succeeded.
- [ ] **P3: Monitor for >200k token docs** — Multi-step summarizer if needed.
- [ ] **P3: Dependency injection refactor** — Inject dependencies for testability.
- [ ] **P3: Serve modern image formats (WebP/AVIF)** — ~30-50% size reduction with format negotiation.
- [ ] **P3: Affinity-aware image selection** — Pick flattering/unflattering photos based on source affinity scores.
- [ ] **P3: Personalized feed** — User interest matching + feed ranking + AI-curated digest.
- [ ] **P3: Self-service account merge via linked email** — When a user links an email that belongs to an existing account, offer to merge accounts automatically (with confirmation). Currently merging is admin-only. Would eliminate admin toil for duplicate account resolution. **Files:** `LinkedEmailsController` (add merge flow), `AccountMergeService` (adapt for self-service with safety checks). **Effort:** L. **Depends on:** Multi-email support (linked_emails table). **Note:** Admin-side redirect now done (v1.27.10.0).
- [ ] **P3: OAuth conflict → merge redirect parity** — `OauthController#handle_google_link` (line 142) shows "already associated" error when Google email belongs to another user. Apply same redirect-to-merge pattern as admin linked emails. **Files:** `app/controllers/oauth_controller.rb`. **Effort:** S.

## Event Ticketing & ActBlue Webhooks

- [ ] **P2: Event-level advisory lock for at_capacity races** — `with_lock` in `ActbluePaymentProcessor` locks individual invitation rows, not the event. Two concurrent webhooks arriving at a capacity-1 event can both see `at_capacity? = false` inside their respective invitation locks and both auto-confirm, overfilling by 1. Fix: wrap the capacity check + confirm in `Event.with_advisory_lock("event_capacity_#{event.id}")`. Pre-existing race, not introduced by webhook review PR, but worth hardening. **Files:** `app/services/actblue_payment_processor.rb`. **Effort:** S.
- [ ] **P2: ActBlue webhook rate limiting** — `POST /webhooks/actblue` has basic auth but no rate limit. An attacker with (or without) valid creds could flood the endpoint and fill `actblue_webhook_events` with garbage. Idempotency protects counts but not storage or DB connection pool. Design question: whitelist ActBlue source IPs, or rolling-window rate limit, or both? **Files:** `app/controllers/actblue_webhooks_controller.rb`, likely a new middleware. **Effort:** M.
- [ ] **P2: SolidQueue watchdog for event confirmation emails** — `EventMailer.confirmation.deliver_later` silently enqueues even if workers are down or crashed. Admin sees success flash, member never gets confirmation. Add a rake task `events:retry_confirmation_emails` that finds confirmed invitations without a corresponding sent `UserEmail` record within N hours, re-enqueues. Also add an oldest-job-age alert on `solid_queue_jobs`. **Effort:** S.
- [ ] **P2: Detect and merge-compatible-reconcile shared event invitations** — Current v1 behavior (shipped in #876): if admin tries to merge two users who both hold non-declined invitations for the same event, we refuse with an error asking them to reconcile manually. Better UX: offer a "keep target's seats, absorb source's extra payment as additional seats" option in the merge preview, with a seat-math summary. Need a design pass first — there are ambiguous cases (both confirmed? source declined after target confirmed? payment amounts differ?). **Files:** `app/services/account_merge_service.rb`, `app/views/admin/users/_merge_preview.html.erb`. **Effort:** M.
- [ ] **P3: `Admin::EventsController#invite` bare rescue** — pre-existing `rescue => e` on the invite action (line 49). Violates CLAUDE.md "no bare rescues." Replace with `rescue StandardError => e`. Not introduced by #876 but flagged during its failure-mode review. **Effort:** XS.

## Completed

Items moved here when done. Version-tagged for traceability.

- [x] **Revise post gen prompt for berkeley_reader — facts-first structure** — DONE (v1.12.2.0, PR #319): Three-act article structure implemented — Act 1 common-sense facts, Act 2 connect dots, Act 3 earned crescendo. berkeley_reader eval baseline established (avg 0.627). 19/19 evals passing.
- [x] **Phase 1 outline missing ~32% of the time — no retry, no alerting** — DONE (v1.12.2.0, PR #319): Root cause was `max_tokens: 8192` too small with outline last in schema → truncation. Fix: `LlmOutputValidator` concern with truncation retry + `max_tokens` bumped 8192→16384 across all LLM call sites. Evals 15/19 → 19/19.
- [x] **Compare research briefing to format_research_context for Phase 2 improvement** — DONE: `ResearchBriefingConcern` formats structured Phase 1b briefing into Phase 2 prompt context with evidence-to-outline mapping, figure profiles, gap guards, and narrative threads. Falls back to flat format for posts without briefings. pg_approval +19% (0.598 → 0.711). 17/18 evals passing.
- [x] **Upload media integration test** — DONE (v1.7.0.0): Happy-path test with `fixture_file_upload` that creates ContentMedia.
- [x] **Drag-to-reorder tweets** — DONE (v1.7.0.0): `@dnd-kit` + `MOVE_TWEET` reducer action + SortableTweetCard wrapper.
- [x] **Real X.com avatar in tweet composer** — DONE (v1.7.0.0): Shows Garry's X profile image from SocialConnection, falls back to position number.
- [x] **Tool failure resilience in ToolCallingLoop** — DONE: Added per-tool `rescue => e` in execute_tool_calls. On error, feeds error message back to LLM as `tool_result` with `is_error: true` so it can retry or pivot. Logs error in tool_call_log with error class. Emits `:tool_error` callback. All 4 consumers (ChatResponderService, ResponseGenerationService, XThreadDesignerService, ApplicantAffinityScorer) benefit automatically.
- [x] **Long tweet embed redesign** — DONE (v1.18.0.0): Three-tier tweet rendering (<=280: widget, 281-3500: full blockquote, >3500: truncated + expand/collapse). EmbedRegistry refactor DRYs 5 extraction loops. New `{{blockquote:URL|text}}` syntax for editorial excerpts. Engagement stats in attribution. Updated prompt guidance and evals.
- [x] **Per-account voice profiles for X threads** — DONE (v1.18.0.0): WritingVoice + WritingContext replace hardcoded VOICE_RULES in XThreadPromptBuilder, XTweetComposerService, XThreadDesignerService, XThreadEditService, and DigestPromptBuilder. Voice selector dropdown in XThreadDesigner, AdminBar, and digest generate modal. Template interpolation ({{author_name}}, {{account_handle}}) in WritingContext.
- [x] **MembershipReviewer "Sent" tab** — DONE: Client-side tab + filter in MembershipReviewer.tsx.
- [x] **LLM fallback for fact-check apply when deterministic patching fails** — DONE (v1.11.7.0): `LlmTextPatcher` module with paragraph-scoped Sonnet editing. Phase 2 in `apply_fact_check` tries LLM after SafeTextPatcher failures. Advisory items get Accept/Ignore buttons. `patch_methods` tracks deterministic vs LLM vs failed.
- [x] **Perplexity grounded evidence for fact-check** — DONE (v1.11.7.0): `PerplexityService` with sonar model added to evidence blast. Grounded answers + citations reduce false "unsourced" findings.
- [x] **Captain → UrlContentFetcher integration** — DONE: Captain-first fetch for WaPo/NYT/SF Standard in UrlContentFetcher, background RAG ingestion from chat via CaptainArticleIngestionJob, Captain augments Exa in PostResearchService/PostSourceFinderService/SourceAuditService.
- [x] **Captain supplement in NewsScanService** — DONE (v1.11.12.0): Captain `search_all` per channel after Exa in daily news scan, all 9 outlets, dedup against Exa results.
- [x] **Global Captain rate limiter** — DONE (v1.11.12.0): DB-backed daily limit (500/day) via CaptainApiLog with 5-min cached check. All callers check `within_daily_limit?` before searching.
- [x] **Story Finder "search for more sources" on post edit page** — DONE (v1.15.1.0): 3-provider progressive source finder with Groq clustering. Perplexity + Exa + Captain in parallel with progressive rendering. Groq Llama 3.3 70B clusters results into editorial story angles (~1.2s). P50 < 5s total, first results at ~2s.
- [x] **Shared GroqApiClient concern** — DONE: Extracted `app/services/concerns/groq_api_client.rb` from `GroqClusterService`. Provides `groq_post` + `groq_request_with_retry` + shared error classes. Used by `GroqClusterService` and `GroqQuerySimplifier`. GrokSearchService left alone (different API: xAI Responses, not OpenAI chat completions).
- [x] **Enrich source finder query with post context** — DONE (v1.15.0.0): Perplexity search includes post title, TLDR, channels, and existing URLs in query context.
- [x] **AdminBar multi-thread status** — DONE (v1.16+): Show per-account thread status in admin bar.
- [x] **Migrate E2E tests to Playwright** — DONE: Playwright setup with signup, magic link, and full application flow tests.
- [x] **Social auth OAuth state parameters (X, LinkedIn)** — DONE: CSRF state parameter validation + PKCE fully implemented in `social_auth_controller.rb` for both X and LinkedIn OAuth flows.
- [x] **Odo Workbench (voice profiles + extraction + voice lab)** — DONE (v1.19.0.0+): Full Voice Lab v3 shipped — auto-eval pipeline, source manager UI, article discovery, eval workbench, two-panel inbox-style layout. Voice extraction wizard, voice DNA renderer, voice sample ingester all complete.
- [x] **ContentMedia#ai_readable_content** — DONE: Duck-typed method implemented on both ContentMedia and ContentSource for unified AI text access across media types (OCR, transcripts, descriptions).
- [x] **Expand PostReingestJob tests** — DONE: 14 new tests covering pipeline execution order, multi-work-type processing, graceful shutdown, timeout edge cases, ProcessingRun completeness, and full status progression
- [x] **Upload media integration test** — DONE (v1.7.0.0)
- [x] **Drag-to-reorder tweets** — DONE (v1.7.0.0)
- [x] **Real X.com avatar in tweet composer** — DONE (v1.7.0.0)
- [x] **V2 media upload migration** — DONE (v1.7.0.0): Migrated from sunset v1.1 to v2 INIT/APPEND/FINALIZE
- [x] **Token refresh resilience** — DONE (v1.7.0.0): Preserve refresh_token on transient errors
- [x] **Rate limit retry in posting pipeline** — DONE (v1.7.0.0): Up to 3 retries with API-provided delay
- [x] **ToolCallingLoop error resilience** — DONE: Per-tool rescue + is_error flag (this branch)
- [x] **Tool failure resilience in ToolCallingLoop** — DONE: Per-tool rescue + is_error (this branch)
- [x] **Admin chat analytics dashboard** — DONE: `/admin/chats` with 8 sections
- [x] **InboxQueue edit-mode tests** — DONE: Comprehensive tests (lines 718-1065)
- [x] **Eval cache robustness** — DONE: verify_all/verify_entry validation
- [x] **Revision instructions on stories:regenerate** — DONE: Wired through job + service + controller
- [x] **Stuck email alerting** — DONE: Logs at WARN level, feeds Sentry
- [x] **Fix upload_media content_type crash** — DONE: Uses create_from_upload! now
- [x] **Fix find_by_permaslug NoMethodError** — DONE: Code uses find_by_slug correctly
- [x] **Controller rescue for past-time schedule** — DONE: Rescue present and tested
- [x] **Sentry error tracking** — DONE: sentry-ruby + sentry-rails configured
- [x] **Analytics (PostHog)** — DONE: Integrated in layout with user identification
- [x] **Staging environment** — DONE: fly.staging.toml, garryslist-staging app
- [x] **Email delivery (Resend)** — DONE: Gem + ActionMailer configured
- [x] **Region channels** — DONE: channel_type "region" with scope + predicate
- [x] Extract eval docs from CLAUDE.md into docs/EVALS.md (v0.24)
- [x] Load all user memories into chat context (v0.24)
- [x] MembershipReviewer.tsx (v0.23.0.0)
- [x] InboxQueue.tsx (v0.23.0.0)
- [x] UserContextBuilder (v0.23.0.0)
- [x] DigestMailerHelper -> UserEmailHelper rename (v0.23.0.0)
- [x] Welcome email evals (v0.23.0.0)
- [x] Integration test for full conversation cycle (v0.23.0.0)
- [x] Auto-improving response prompts (v0.24)
- [x] Per-message async channel classification (chat analytics)
- [x] Search quality tracking (result_count in tool_call_log)
- [x] Voice-specific eval suite for email responses (v0.24)
- [x] Welcome email dynamic from-address (v1.5.1)
- [x] inbox_responses error path tests (v1.5.1)
- [x] Stuck email detection + recovery (v1.5.1)
- [x] Status pane in DigestReviewer + InboxQueue (v1.5.1)
- [x] Async batch email sending (v1.5.1)
- [x] Webhook event display (v1.5.1)
- [x] Resend batch API retry (v1.5.1)
- [x] Copy buttons for prompt/response
- [x] Progress indicator for reingest
- [x] Post preview (v0.23.2)
- [x] Drag-and-drop photo upload (v0.23.2)
- [x] Featured image selection eval test
- [x] Verbatim quote flow evals
- [x] Web search in applicant affinity scoring (PR #168, v1.6.2.0)
- [x] Web search in email replies (PR #168, v1.6.2.0)
- [x] Hybrid search (tsvector + vector fusion)
- [x] Personalized chat search
- [x] Tighten RAG distance threshold
- [x] SearchService semantic mode
- [x] NewsExplorerTool semantic mode
- [x] Cmd+K keyboard shortcut
- [x] Live block list fetch via X API (v0.16.5.0)
- [x] YouTube transcript fetching
- [x] PDF/document support
- [x] Featured image captions & credits
- [x] Video max-height constraint
- [x] PostClassification inherited flag bug
- [x] Duplicate video transcribe bug
- [x] Cleanup TweetIngestionJob dead code
- [x] Concurrency v3: Bundle completeness tracking (v0.18.0)
- [x] Concurrency v4: Defer URL crawling to parallel I/O (v0.18.0)
- [x] Quoted tweet media expansion
- [x] Better error display for failed posts
- [x] Full URL processing consolidation (v0.18.0)
- [x] Generation cites Related Context sources
- [x] Investigate entity search and RAG as a tool
- [x] Rate limiting
- [x] Health check endpoint
- [x] Error pages
- [x] Favicon
- [x] Remove dead homepage chat widget
- [x] ContentSummarizer verbatim tags (v0.14.3)
- [x] Homepage fragment caching (v0.16)
- [x] Post page caching (v0.16)
