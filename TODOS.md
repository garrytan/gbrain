# TODOs

Tracked tasks and future work for Garry's List. Organized by feature area, prioritized with X Threads + Email quality as current focus.

## P0: Do Now

### Social Media Video Download + Transcription
- [ ] **Download and transcribe TikTok/Instagram Reels/Threads videos via yt-dlp + Whisper** — Currently social media URLs only get oEmbed metadata (caption, author, thumbnail). Videos aren't downloaded, so there's no audio transcript. The full pipeline should be: detect video URL → download via yt-dlp → store as ContentMedia in S3 → extract audio with ffmpeg → transcribe via Groq Whisper → store transcript in raw_content. All the downstream pieces exist and are battle-tested on tweet videos (`VideoTranscriber`, `ContentMediaProcessor.download_and_attach_media`, ffmpeg audio extraction, Groq Whisper API). **What's needed:**
  1. Add `yt-dlp` to Dockerfile (`apt-get install yt-dlp` or pip install)
  2. Create `SocialMediaVideoDownloader` service — shells out to `yt-dlp` to download video file to temp path, returns the file. Handles TikTok anti-bot (yt-dlp has built-in handling), rate limits, and timeouts. Supports TikTok, Instagram Reels, and Threads video URLs.
  3. In `UrlContentFetcher#fetch_social_media`, after oEmbed: call `SocialMediaVideoDownloader.download(url)` → create `ContentMedia(media_type: :video)` → attach file to S3 via ActiveStorage → mark for transcription
  4. `VideoTranscriber` already picks up ContentMedia with `needs_transcript` scope — ffmpeg extracts audio → Whisper transcribes → stores in `extracted_text`
  5. Append transcript to ContentSource `raw_content` (same pattern as `fetch_social_media_transcript` currently does with Supadata, but using our own Whisper output instead)
  6. This replaces the Supadata dependency (`SupadataTranscriptService`) for social media transcription — keep Supadata as fallback if yt-dlp fails
  7. Dedup via content hash (`ContentMedia` already has SHA256 dedup built in)
  **Cost:** Whisper is ~$0.04/hr audio (~$0.0007/min). yt-dlp is free. ffmpeg already in Dockerfile. **Files:** New `app/services/social_media_video_downloader.rb`, modify `app/services/url_content_fetcher.rb` (`fetch_social_media`), Dockerfile (add yt-dlp). **Depends on:** Social media URL routing PR (#463) merged. **Effort:** M.

### Post Generation
- [x] **Revise post gen prompt for berkeley_reader — facts-first structure** — DONE (v1.12.2.0, PR #319): Three-act article structure implemented — Act 1 common-sense facts, Act 2 connect dots, Act 3 earned crescendo. berkeley_reader eval baseline established (avg 0.627). 19/19 evals passing.
- [x] **Phase 1 outline missing ~32% of the time — no retry, no alerting** — DONE (v1.12.2.0, PR #319): Root cause was `max_tokens: 8192` too small with outline last in schema → truncation. Fix: `LlmOutputValidator` concern with truncation retry + `max_tokens` bumped 8192→16384 across all LLM call sites. Evals 15/19 → 19/19.

### Research Briefing → Phase 2 Integration
- [x] **Compare research briefing to format_research_context for Phase 2 improvement** — DONE: `ResearchBriefingConcern` formats structured Phase 1b briefing into Phase 2 prompt context with evidence-to-outline mapping, figure profiles, gap guards, and narrative threads. Falls back to flat format for posts without briefings. pg_approval +19% (0.598 → 0.711). 17/18 evals passing.

### X Thread Posting
- [x] **Upload media integration test** — DONE (v1.7.0.0): Happy-path test with `fixture_file_upload` that creates ContentMedia.
- [x] **Drag-to-reorder tweets** — DONE (v1.7.0.0): `@dnd-kit` + `MOVE_TWEET` reducer action + SortableTweetCard wrapper.
- [x] **Real X.com avatar in tweet composer** — DONE (v1.7.0.0): Shows Garry's X profile image from SocialConnection, falls back to position number.

### Infrastructure
- [x] **Tool failure resilience in ToolCallingLoop** — DONE: Added per-tool `rescue => e` in execute_tool_calls. On error, feeds error message back to LLM as `tool_result` with `is_error: true` so it can retry or pivot. Logs error in tool_call_log with error class. Emits `:tool_error` callback. All 4 consumers (ChatResponderService, ResponseGenerationService, XThreadDesignerService, ApplicantAffinityScorer) benefit automatically.

## P1: Should Do Soon

### Post Generation
- [x] **Long tweet embed redesign** — DONE (v1.18.0.0): Three-tier tweet rendering (<=280: widget, 281-3500: full blockquote, >3500: truncated + expand/collapse). EmbedRegistry refactor DRYs 5 extraction loops. New `{{blockquote:URL|text}}` syntax for editorial excerpts. Engagement stats in attribution. Updated prompt guidance and evals.

### X Thread Posting
- [ ] **Auto-thread on post publish** — When a Post is published, automatically generate an XThread and schedule it. Add callback/job in `Post#publish!` that creates XThread + `XThreadDesignJob`, auto-schedules after generation completes. Admin can still review/edit before scheduled time. **Depends on:** X Thread v1 proven reliable with manual posting first.
- [ ] **Dynamic few-shot thread examples** — Load best-performing thread examples from XPost DB instead of hardcoded constants in `get_thread_examples` tool. Requires grouping XPosts by conversation_id, computing per-thread metrics. **Depends on:** X Thread v1 shipped.
- [x] **Per-account voice profiles for X threads** — DONE (v1.18.0.0): WritingVoice + WritingContext replace hardcoded VOICE_RULES in XThreadPromptBuilder, XTweetComposerService, XThreadDesignerService, XThreadEditService, and DigestPromptBuilder. Voice selector dropdown in XThreadDesigner, AdminBar, and digest generate modal. Template interpolation ({{author_name}}, {{account_handle}}) in WritingContext.
- [ ] **Org voice (separate from personal voice)** — Add org-level WritingVoice (e.g. @garryslist institutional voice) that lives on a specific user's voice profile but is flagged as org. XThreadDesignerService `also_post_to_org` should use org voice for the cross-post instead of deep_dup. **Depends on:** Per-account voice profiles shipped.
- [ ] **Org cross-post content adaptation** — When cross-posting to @garryslist via `also_post_to_org`, regenerate thread with org-appropriate framing instead of copying personal thread verbatim (`tweets.deep_dup`). Currently the org thread gets @garrytan-specific language and first-person references. Needs org voice profile in prompt builder + async regeneration before posting. **Files:** `app/controllers/admin/x_threads_controller.rb:221-228` (the `deep_dup` site), `app/services/x_thread_designer_service.rb`. **Depends on:** Per-account voice profiles shipped.

### Email System
- [ ] **Rewrite examples scoped by admin** — `ResponsePromptBuilder#rewrite_examples_section` loads 5 most recent edited responses globally. Should scope to editing admin's own rewrites (`.where(edited_by: current_admin)` with fallback to global if <3 rewrites). **Depends on:** enough edits per admin.
- [ ] **Email open tracking via logo beacon** — Add a per-email tracking pixel at the bottom of digest/welcome emails (use the logo image). Records open events in `LinkClick` with a special `short_link` for the beacon. Note: open tracking is increasingly unreliable (Apple MPP, proxy prefetching) — treat as supplementary signal, not primary metric. **Effort:** M. **Depends on:** gli.st link tracking shipped (v1.15.0.0).
- [ ] **EventMailer link shortening** — EventMailer uses static HTML templates (not the `body_to_html` pipeline), so `shorten_email_urls` doesn't apply. Needs a separate integration approach — either post-process the rendered HTML or add shortening directly to the ERB templates. **Effort:** M. **Depends on:** gli.st link tracking shipped (v1.15.0.0).
- [ ] **X post short URLs (6-char codes)** — Generate 6-char short URLs for posts shared on X. `ShortLink.for_url(url, source: "x_post")` with `generate_code(length: 6)`. Wire into X thread posting pipeline. **Effort:** S. **Depends on:** gli.st link tracking shipped (v1.15.0.0).
- [ ] **Admin sharing dialog with short URLs** — Admin can generate short URLs for manual sharing (copy to clipboard). Small UI in admin post actions. `source: "manual"`. **Effort:** S.
- [ ] **Link click analytics dashboard** — Admin dashboard showing clicks by link, by user, by email. Aggregated stats in `/admin/links`. **Effort:** M. **Depends on:** gli.st link tracking shipped (v1.15.0.0), enough click data.

### Admin UI
- [x] **MembershipReviewer "Sent" tab** — Members has To Review / Skipped / All but no Sent tab. Client-side only — add tab definition + filter in `MembershipReviewer.tsx`. Matches Inbox and Digest reviewer UIs.
- [x] **LLM fallback for fact-check apply when deterministic patching fails** — DONE (v1.11.7.0): `LlmTextPatcher` module with paragraph-scoped Sonnet editing. Phase 2 in `apply_fact_check` tries LLM after SafeTextPatcher failures. Advisory items get Accept/Ignore buttons. `patch_methods` tracks deterministic vs LLM vs failed.
- [x] **Perplexity grounded evidence for fact-check** — DONE (v1.11.7.0): `PerplexityService` with sonar model added to evidence blast. Grounded answers + citations reduce false "unsourced" findings.
- [ ] **Desktop/email notifications for long-running admin tasks** — Web Notifications API (push) or admin email when async tasks complete (discovery, voice synthesis, post generation). Eliminates spinner-staring for operations >30s. **Effort:** M-L. **Priority:** P2. **Depends on:** At least one async workflow >30s in production (venue crawl qualifies).

### Name Validation
- [ ] **Async server-side LLM name validation via after_commit job** — Currently `NameValidationService.validate` is called only from JS (client-side gate). Users with JS disabled or who bypass the client gate can submit names like "Abraham Lincoln" unchecked. Add an `after_commit` callback on User that enqueues an async job calling `NameValidationService.validate(name)` when `name` changes. On failure → set `name_flagged = true` with the LLM reason. This avoids adding ~500ms latency to the signup request. The fast-path checks (`single_name?`, `non_latin_name?`) already run in the `before_save` callback. **Files:** `app/models/user.rb` (add after_commit), new `NameValidationJob`, `app/services/name_validation_service.rb` (already exists). **Depends on:** Haiku API key configured in production.

### Admin UI — Timezone Timestamps
- [ ] **Convert remaining ~44 admin view files to local_time helpers** — Phase 1 converted the 12 highest-traffic admin pages. Remaining files still use `.strftime()` and `time_ago_in_words()` with raw UTC timestamps. Convert to `admin_datetime()`, `admin_date()`, `admin_short_datetime()`, `admin_time()`, and `local_time_ago()` helpers. **Files:** All `app/views/admin/**/*.html.erb` not already converted.
- [ ] **Convert 3 admin mailer templates to Pacific Time** — Admin mailer templates (server-rendered, no JS) need `.in_time_zone("Pacific Time (US & Canada)")` instead of `local_time` gem. **Files:** Admin mailer ERB templates.

### Security
- [ ] **Device banning** — Extend ip_blocks pattern to block by device_id. Rack::Attack checks device cookie in addition to IP. Catches VPN hoppers who switch IPs but keep the same browser. **Files:** `IpBlock` model (add `device_id` block type or separate `DeviceBlock` model), `rack_attack.rb` (check device cookie). **Depends on:** IP blocking + device fingerprinting (shipped in v1.17.0.0). **Effort:** S.
- [ ] **Social auth OAuth state parameters (X, LinkedIn)** — Add CSRF state parameter validation to X and LinkedIn OAuth flows in `social_auth_controller.rb`. Same fix as Google OAuth (SecureRandom.hex(32) + secure_compare).
- [ ] **IPQualityScore IP reputation at signup** — Call IPQS API on registration to detect VPN/proxy/TOR/datacenter/bot IPs. Store fraud_score + flags in `signup_metadata`. Flag suspicious signups for admin review. Wire IPQS fraud_score into daily IP block report as auto-suggested blocks for IPs scoring >85. Catches bot farms and residential proxy abuse that IP matching alone misses. Free tier = 1K lookups/mo, $99/mo for 5K. **API docs:** https://www.ipqualityscore.com/documentation/proxy-detection-api/overview **Files:** New `IpReputationService`, call from `ApplicationController#build_signup_metadata` or async via job. Store in `signup_metadata[:ip_reputation]`. **Depends on:** IPQS account + API key.

### Odo Workbench
- [ ] **Extract shared MultiProviderSearchService** — `PostSourceFinderService`, `WriterArticleDiscoveryService`, and `NewsScanService` share 60%+ identical patterns: parallel `Concurrent::Promises` futures, URL dedup via `normalize_url`, result normalization, wall timeouts, and fallback enrichment. Extract a shared concern or base class for the parallel-search-dedup-enrich pipeline. ~200 LOC refactor across 3-4 files. **Files:** `app/services/post_source_finder_service.rb`, `app/services/writer_article_discovery_service.rb`, `app/services/news_scan_service.rb`. **Effort:** M. **Depends on:** Rich article discovery PR shipped (v1.18.0.0).
- [ ] **Auto-resolve voice from X account chain** — When a post's root content source is from an X account (e.g., @garrytan), auto-set `writing_voice_id` to that X account's linked User's primary WritingVoice during Quick generation. Chain: Post → content_bundle → root_content_source → XPost → x_account → SocialConnection → User → `WritingVoice.primary_for(user)`. **Why:** Makes Quick generation use the right voice without admin intervention. Currently defaults to `primary_for(author)` which works for single-author but breaks when multiple authors have voices. **Files:** `app/services/concerns/post_generation_core.rb` (`save_voice_and_context_defaults!`), needs SocialConnection → User mapping confirmed. **Effort:** S-M. **Depends on:** Voice/context selection PR shipped + SocialConnection → User mapping confirmed.
- [ ] **Content-based dedup for article discovery** — Hash first 200 chars of scraped content to catch cross-posts and syndication dupes (same article on multiple sites). Currently dedup is URL-only — syndicated content with different URLs appears as separate results. **Effort:** S. **Priority:** P3. **Depends on:** Smart discovery PR shipped.
- [ ] **Iterative venue loading ("Load 5 more" / "Grab all")** — Per-venue buttons in discovery UI with time estimates. Desktop notification or email when extended crawl completes. Currently capped at 5 scrapes per venue; prolific writers (200+ essays) need the full corpus. **Effort:** M. **Priority:** P2. **Depends on:** Smart discovery PR shipped + venue crawl working in production.

## P2: Important but Can Wait

### Engagement Ratings
- [ ] **Profile `admin_rating` performance in production** — `User#admin_rating` loads all rated notes into Ruby and iterates. For users with many notes this could be slow. SQL `SUM(CASE WHEN...)` would be faster but harder to maintain. The `loaded?` check mitigates N+1 case. Monitor after launch — if p99 of `admin_rating` exceeds 10ms, switch to SQL aggregate. **Depends on:** v1.10.2.0 shipping and generating real usage data.

### X Thread Posting
- [ ] **Chunked media upload for videos >5MB** — `XApiService#upload_media` now uses INIT/APPEND/FINALIZE for all uploads (v1.7.0.0), but only sends a single APPEND segment. For large videos, add multi-segment APPEND loop (5MB chunks). **Depends on:** video tweet demand.

### Email System
- [ ] **Political Operator Score (continuous expertise scoring)** — Replace the heuristic `compute_expertise_level` (novice/engaged/operator) with a continuous 0-10 score computed by Llama during memory tool calls. Score stored on UserPoliticalProfile, updated incrementally as we learn more about the user. Drives digest tone (already wired via `expertise_level` in DigestContextBuilder → DigestPromptBuilder), plus chat context and admin panel display. Current heuristic uses profile completeness + essays + digest count — fine for now but can't distinguish "filled out a form" from "actually understands California politics." LLM scoring can assess real political sophistication from essay content, chat conversations, and reply quality. **Files:** `UserPoliticalProfile` (add `political_operator_score` column), memory tool calls, new `PoliticalOperatorScorerService`. **Depends on:** Llama integration for memory tools, enough user data to validate scoring accuracy.
- [ ] **Odo Workbench (voice profiles + extraction + voice lab)** — Full roadmap in `docs/designs/ODO_WORKBENCH_TODOS.md`. PR 1 (eval gate) shipped, PR 2 (voice extraction wizard) shipped, PR 3 (eval workbench + source management) in progress.
- [ ] **Custom batch emails** — Extend DigestRun with `targeting_criteria` JSONB for sending to cross-sections of users.
- [ ] **Confidence-based auto-send** — Auto-send simple replies scoring >0.9 on eval criteria. **Depends on:** response evals baseline.
- [ ] **rewrite_examples_section query performance** — Add partial index on `[:email_type, :updated_at] WHERE final_body IS NOT NULL`. **Trigger:** response generation >500ms.
- [ ] **Delivery event caching** — Cache delivery event summaries on UserEmail itself. **Trigger:** review page load >500ms.

### Chat & RAG
- [ ] **Agent meta prompt reliability** — Strengthen prompt instructions to always output agent_meta, add eval cases, validate JSON more strictly. **Depends on:** `/admin/chats` showing sparse data.
- [ ] **ApplicantAffinityScorer RAG context** — Retrieve GL posts/tweets about applicant's stated issues to ground scoring in actual community positions.
- [x] **Captain → UrlContentFetcher integration** — DONE: Captain-first fetch for WaPo/NYT/SF Standard in UrlContentFetcher, background RAG ingestion from chat via CaptainArticleIngestionJob, Captain augments Exa in PostResearchService/PostSourceFinderService/SourceAuditService.
- [x] **Captain supplement in NewsScanService** — DONE (v1.11.12.0): Captain `search_all` per channel after Exa in daily news scan, all 9 outlets, dedup against Exa results.
- [ ] **Captain backfill for existing URL-only articles** — Rake task `captain:backfill` to find ContentSources with `paywall_blocked: true` + Captain-supported domains, fetch full content, ingest to RAG. Rate-limited. ~50 LOC. **Depends on:** Ship 1 in production, prod data confirming paywall-blocked records worth upgrading.
- [x] **Global Captain rate limiter** — DONE (v1.11.12.0): DB-backed daily limit (500/day) via CaptainApiLog with 5-min cached check. All callers check `within_daily_limit?` before searching.
- [ ] **Captain dataset routing per channel** — Map channel types (issue, region, politician) to relevant Captain dataset groups instead of one-size-fits-all. E.g., Bay Area channels → bay_area datasets, state-level → california, national policy → national. Uses `CaptainService::DATASET_GROUPS`. **Depends on:** per-dataset hit rate data from `/admin/captain`. **Effort:** M.
- [ ] **Captain query quality model** — Train a lightweight classifier to predict whether a query will return results before sending it to Captain. Uses CaptainApiLog data (query text → result_count > 0). Saves budget by skipping queries predicted to return zero results. **Depends on:** 30+ days of CaptainApiLog data. **Effort:** L.
- [ ] **Worthiness-aware RAG** — Use XPost worthiness classification to filter what goes into RAG. Prevent low-quality content from polluting search results.
- [ ] **Media content in RAG** — Create ContentChunks for video transcripts, image OCR text. Add `content_media_id` to ContentChunk.

### Fact-Check
- [ ] **Perplexity in other pipelines** — Use PerplexityService in PostResearchService and chat tools for grounded fact-checking beyond the evidence blast. Perplexity now proven in source finder (v1.15). **Effort:** M.
- [ ] **Perplexity result caching by claim hash** — Cache PerplexityService.verify_claim results by claim text hash to avoid re-querying identical claims across re-runs. Short TTL (24h). **Effort:** S.

### Content Pipeline
- [x] **Story Finder "search for more sources" on post edit page** — 3-provider progressive source finder with Groq clustering (v1.15.1.0). Perplexity + Exa + Captain in parallel with progressive rendering. Groq Llama 3.3 70B clusters results into editorial story angles (~1.2s). P50 < 5s total, first results at ~2s.
- [ ] **Story Finder → Story assignment** — Let admins assign a cluster directly to an existing Story from the Story Finder page (dropdown or typeahead on each cluster card). Currently clusters generate standalone posts — linking them to Stories requires a separate admin step. **Files:** `_cluster_card.html.erb` (add assign UI), `admin/stories_controller.rb` (add assign endpoint), `NewsScanCluster` (add `story_id` column). **Effort:** M. **Depends on:** Story Finder top-level page shipped.
- [x] **Shared GroqApiClient concern** — DONE: Extracted `app/services/concerns/groq_api_client.rb` from `GroqClusterService`. Provides `groq_post` + `groq_request_with_retry` + shared error classes. Used by `GroqClusterService` and `GroqQuerySimplifier`. GrokSearchService left alone (different API: xAI Responses, not OpenAI chat completions).
- [ ] **Admin dashboard zero-result rate comparison** — Once `metadata.pre_optimization_query` accumulates (~2 weeks), add admin panel showing hit rate for LLM-simplified vs deterministic queries and before/after zero-result rate trend. Proves feature ROI. **Depends on:** LLM query optimization PR shipped + 2 weeks of production data. **Files:** `app/controllers/admin/captain_controller.rb`, `app/views/admin/captain/show.html.erb`, `CaptainApiLog` scopes. **Effort:** M. **Priority:** P2.
- [ ] **Migrate NewsScanClusteringService to Groq** — Replace Sonnet with Groq for 4x speed, 50x cost savings. Same ClusterBriefingTool schema. **Effort:** M. **Priority:** P2.
- [ ] **Archive fallback for paywalled sites** — When Firecrawl fails on paywalled sites, try archive.is or archive.org/web as fallback.
- [ ] **ContentMedia#ai_readable_content** — Duck-typed method for unified AI text access across media types (OCR, transcripts, descriptions). Pattern established by ContentSource#ai_readable_content.

### Admin UI
- [ ] **Retry button for error-state media** — Re-enqueue download/processing job for media with `processing_status: :error`.
- [ ] **Diff view for regenerate** — Show what changed between old/new content after regeneration.
- [ ] **Bulk actions on pending posts** — Approve/reject multiple posts at once from pending queue.
- [ ] **Fact-check diff: Design A upgrade (Track Changes)** — Character-level inline highlights with margin notes, like Google Docs suggestions. Position data infrastructure is ready (`offset` + `length` in `annotate_positions`). Would require wrapping body text in `<mark>` spans and scroll-synced margin popovers. ~80 LOC ERB + 40 LOC JS. See `docs/designs/FACT_CHECK_ALTERNATIVES.md` for full design spec. **Depends on:** V1 diff view shipped and validated.
- [ ] **Fact-check diff: Fuzzy position matching** — If V1 exact `String#index` matching has low hit rate (many items in "Unlocated" section), add Levenshtein/substring matching with a confidence threshold to reduce false positives while avoiding wrong-line placement. Measure hit rate from production fact-check runs first. **Depends on:** V1 diff view shipped, production data showing hit rate.

### Testing
- [ ] **JS tests for UI loading state fixes** — Vitest/Stimulus tests for loading states in AdminBar.tsx, VideoThumbnailSelector.tsx, media_actions_controller.js, pin_button_controller.js.
- [ ] **Story representative image selection evals** — Eval suite for representative thumbnail selection. YAML cases + Sonnet-as-judge.
- [ ] **News Bias Eval Suite** — 8-12 YAML cases with known-bias articles and expected score ranges. **Depends on:** V1 live with data.
- [ ] **Extract BaseEvalRunner from FactCheckEvalRunner + SourceFinderEvalRunner** — Both runners share ~60% identical code: YAML loading, cache key generation, expectation evaluation loop, judge invocation, verbose logging. Extract shared infra into `test/evals/base_eval_runner.rb`. Each suite overrides: `SUITE_NAME`, `PROMPT_SOURCE_FILES`, `run_service` (the actual LLM call), and expectation type handlers. **Context:** Decided during source finder eval review (plan decision 5B) to copy-then-extract. Both runners now exist and work — the patterns are clear for extraction. **Files:** `test/evals/base_eval_runner.rb` (new), refactor `fact_check_eval_runner.rb` + `source_finder_eval_runner.rb` to inherit. **Depends on:** Both eval suites stable in CI.

### Search v2
- [ ] **ContentSources full-text search** — Extend SearchService to search articles, tweets, PDFs alongside Posts. Needs tsvector + GIN index on content_sources.
- [ ] **Trigram typo tolerance** — `pg_trgm` + GIN trigram index for "houing" -> "housing" fallback. One migration + ~15 lines.
- [ ] **Search result highlighting** — `ts_headline()` with `<mark>` tags for matched terms.

### Infrastructure
- [ ] **Migrate ActionCable to Redis** — Switch from SolidCable to Redis adapter when building real-time features (MembershipReviewer push updates, InboxQueue polling replacement). Redis infrastructure already provisioned (v1.17.0.0). One-line change in `cable.yml`. **Effort:** S. **Depends on:** Redis infrastructure (shipped in v1.17.0.0).

### Security
- [ ] **CSP violation analysis rake task** — `rake csp:report[logfile]` parses `[CSP Violation]` log entries. **Depends on:** CSP endpoint (shipped).
- [ ] **Remove unsafe_inline from CSP + add nonces** — Migrate ~18 inline scripts + ~40 inline styles. **Depends on:** CSP rake task.

### Infrastructure
- [ ] **Job Worker Telemetry Dashboard** — Use Redis (already in main) to track SolidQueue job workers at 1-minute or 5-minute increments. Store worker count, queue depths, and job durations. Run a daily report that graphs utilization and sends admins a "Job Worker Report" email. Alert if jobs are consistently timing out or all queues are full — signals we need to increase workers. **Why:** VoiceEvalJob runs 5-40 minutes, VoiceLabGenerationJob 15-45 seconds, SynthesizeVoiceJob ~60 seconds. Without telemetry we have no visibility into whether workers are saturated. **Files:** New `JobTelemetryService`, new `JobTelemetryReportJob` (daily cron), Redis keys for worker snapshots, admin dashboard view at `/admin/job_telemetry`. **Depends on:** Redis configured in production (done).
- [ ] **ProcessingRuns for email generation** — Wire WelcomeEmailGenerationJob + DigestEmailGenerationJob to use ProcessingRuns for step-by-step progress tracking.

### Technical Debt
- [ ] **Candidate -> Person/Candidacy migration** — Two chat tools and Race model still use Candidate. Clean up to one representation.
- [ ] **Remove default_scope from ContentMedia and ContentBundleItem** — Replace with explicit named scopes. 50+ call sites to audit.

## P3: Nice to Have / Future

### Embed System
- [ ] **Apply EmbedRegistry to `markdown_with_chat_embeds`** — Same DRY refactor as `markdown_with_embeds`, ~30 min. Chat embeds currently use the old copy-paste extraction pattern. **Files:** `app/helpers/application_helper.rb` (chat embed method). **Depends on:** EmbedRegistry shipped (v1.18.0.0).
- [ ] **Thread-aware tweet rendering** — Show "1/N" badge for tweets that are part of threads. Uses `ContentSource.conversation_id` and `parent_content_source_id` to detect thread membership. **Files:** `app/services/tweet_embed_renderer.rb` (`render_tweet_aside`). **Depends on:** Three-tier rendering shipped (v1.18.0.0).

### React Infrastructure
- [ ] **Wire ReactMountErrorBoundary to Sentry** — Update `componentDidCatch` in `app/javascript/react/shared/reactMount.tsx` to forward errors to Sentry (already configured server-side via `sentry-ruby`/`sentry-rails`). Currently only logs to console.error which is invisible in prod without DevTools open.
- [ ] **Consider migrating modal React components to shared mount utility** — VideoThumbnailSelector, HighlighterModal, and UserNotesWidget use a create-container/destroy-on-close pattern that differs from the page-mount lifecycle in `mountReactComponent`. Evaluate whether the utility can be extended with a `mountReactModal` helper or if their existing cleanup-on-close pattern is sufficient. **Files:** `app/javascript/react/VideoThumbnailSelector.tsx`, `app/javascript/react/HighlighterModal.tsx`, `app/javascript/react/shared/UserNotesWidget.tsx`.

### Pipeline Resilience
- [ ] **Make ProcessJob post-save + xpost-linkage transactional** — Refactor ProcessJob/PostGenerationService boundary so post save (PostGenerationService line 52) and xpost linkage (ProcessJob line 340) happen in a single DB transaction. Currently a crash between these creates an orphan (post exists, xpost.post_id is nil). Recovery fixes shipped add resilience, but the underlying race window remains. Three approaches: (A) pass xpost into PostGenerationService, (B) pre-create post in ProcessJob and pass it in, (C) after_commit callback. Each is 50-100 LOC touching the generation pipeline core. **Files:** `app/jobs/process_job.rb`, `app/services/post_generation_service.rb`. **Context:** Post #1119 was the first observed instance of this failure mode.

### Admin UI
- [ ] **Extract reusable admin drawer Stimulus controller** — Story Finder adds drawer toggle/overlay/scroll-lock logic directly into `story_composer_controller.js`. If a second admin page needs a mobile drawer, extract a generic `drawer_controller.js` that handles open/close/overlay/scroll-lock and let page-specific controllers compose with it. Currently YAGNI — only Story Finder uses this pattern. **Files:** `app/javascript/controllers/story_composer_controller.js`.

### Admin Chat
- [ ] **S3 lifecycle policy for `chat-exports/` prefix** — CSV exports accumulate in S3 indefinitely. Add a 30-day auto-delete lifecycle rule to the bucket. Low urgency (CSVs are small, ~KB each) but good hygiene.

### X Thread Posting
- [ ] **Thread analytics (engagement tracking)** — Fetch engagement metrics from X API post-posting. Dashboard on /admin/x_threads. **Depends on:** enough posted threads.
- [ ] **Centralized AtomScorer/AtomSelector** — Score content "powerfulness" as first-class concept. **Depends on:** usage data to validate scoring.
- [ ] **Drop post_to_org + org_* columns from x_threads** — Cleanup migration after multi-thread per post ships. Remove `post_to_org`, `org_root_tweet_id`, `org_posted_at`, `org_status`, `org_last_error`. **Depends on:** Multi-thread per post shipped.
- [x] **AdminBar multi-thread status** — Show per-account thread status in admin bar. **Shipped in v1.16+.**
- [ ] **Pagination on by_post endpoint** — Not needed until a post has 50+ threads (unlikely in practice).
- [ ] **Retry-all button for failed threads** — Retry every failed thread at once from AdminBar instead of one at a time. Currently each failed thread has its own Retry button via `retry_post` endpoint. Add a "Retry All" button that iterates failed threads and calls `retry_post` for each. **Files:** `AdminBar.tsx` (XThreadStatusSection), `x_threads_controller.rb` (may want a bulk endpoint).
- [ ] **Retry count limit in UI** — `XThread.error_count` already tracks failures. Show the count in the UI and consider disabling retry after N failures (e.g., 5) to prevent infinite retry loops on permanently broken tokens. **Files:** `AdminBar.tsx`, `XThreadDesigner.tsx` (failed state sections).
- [ ] **Expanded error display for failed threads** — Replace tooltip-only error display on AdminBar "Failed" badge with expand/collapse error details. Thread Designer already shows full error text; AdminBar only shows it as a tooltip title attribute. **Files:** `AdminBar.tsx` (XThreadStatusSection, ~line 805).

### Email Digest
- [ ] **Per-email voice override in DigestReviewer** — Allow individual email regeneration with a different voice than the run's default. Currently voice is per-run (`digest_runs.writing_voice_id`). Would require passing `writing_voice_id` to regenerate endpoint and forwarding to `DigestWriterService`. **Files:** `DigestReviewer.tsx`, `digests_controller.rb`, `digest_writer_service.rb`.

### Email System
- [ ] **CSV export for /admin/email_stats** — Download button for mailer engagement stats as CSV. `respond_to` with `format.csv`. **Effort:** S. **Depends on:** email_stats page shipped.
- [ ] **Push notifications for user interests** — Web push when new content matches user topics. Requires service worker + VAPID keys.
- [ ] **Follow-up emails from chat context** — Personalized re-engagement emails referencing chat history + new content.
- [ ] **DRY up eval YAML banned-opener patterns** — 17 files in `test/evals/cases/digest_email/` share identical AI-tell/self-correction exclusion patterns (~12 lines each). Extract to a shared `_shared_patterns.yml` that the eval runner merges into each case's `body_excludes`. Currently works fine with copy-paste; do this when the pattern list grows or new eval cases are added frequently. **Files:** `test/evals/digest_email_eval_runner.rb#load_all_cases`, `test/evals/cases/digest_email/*.yml`.

### Admin UI
- [ ] **Consolidate Spinner component across remaining React files** — `Spinner` (SVG loading indicator) is now shared in `app/javascript/react/shared/AdminButtons.tsx`, but 4 other files still have local copies: `ChatApp.tsx`, `HighlighterModal.tsx`, `PendingReviewWidget.tsx`, `VideoThumbnailSelector.tsx`. Import from `shared/AdminButtons` instead. Each is a 6-line SVG — low-effort DRY cleanup. **Files:** The 4 files above + `shared/AdminButtons.tsx` (already exported).
- [ ] **Funnel date-range picker** — Replace the fixed 24h/7d/30d/90d tabs with a calendar date-range selector (start date + end date). The `funnel_snapshots` table already stores daily rows, so the controller just needs `FunnelSnapshot.where(date: start..end)` instead of `totals_for(days)`. Enables arbitrary analysis windows and week-over-week comparison. **Files:** `app/controllers/admin/dashboard_controller.rb`, `app/views/admin/dashboard/index.html.erb`. **Depends on:** enough backfilled snapshot data to be useful.
- [ ] **React DnD Kanban for story post management** — Kanban board with stories as columns, posts as cards. ~500 LOC React + ~50 LOC controller.
- [ ] **DnD story ordering in admin** — Drag-and-drop reordering of stories in admin index.
- [ ] **Story-level OG tags** — Custom Open Graph meta tags for `/stories/:id` pages.
- [ ] **React post renderer for live preview** — Replace iframe preview with client-side React component. Instant keystroke preview.
- [ ] **Browse unknown failures** — Admin view for ProcessingOutcomes with outcome="unknown_failure".
- [ ] **Realtime updates (replace polling)** — ActionCable/SSE for reviewer UIs (MembershipReviewer, InboxQueue, DigestReviewer). Currently polling detail endpoint for status transitions (generating→generated, sending→sent) + refetching counts after actions. Push-based updates would eliminate polling entirely. Cable.yml configured but no channels built. **Depends on:** Server-side filtering migration shipped and stable.
- [ ] **Shared useServerList hook** — Extract common fetch-with-params pattern (filter/search/page state, debounced search, page reset on filter change) from MembershipReviewer, InboxQueue, DigestReviewer into a shared hook. Currently inlined ~15 lines per component. **Trigger:** A 4th reviewer-style UI is needed. **Files:** `app/javascript/react/shared/useServerList.ts`.
- [ ] **Server-rendered inbox show view markdown** — Replace `pre-wrap` with `markdown()` helper in ERB fallback view.

### Chat & RAG
- [ ] **Analyze meta.confusion from LLM responses** — Collect meta.confusion from Phase 1/2, identify prompt improvements.

### Content Pipeline
- [ ] **Non-homepage PagePosition support** — Admin UI for managing positions on pages other than homepage.
- [x] **Enrich source finder query with post context** — Perplexity search includes post title, TLDR, channels, and existing URLs in query context (v1.15.0.0).
- [ ] **On-demand RAG ingestion from web search results** — Crawl + persist web search results as ContentSource + ContentChunks.

### Search
- [ ] **Search analytics** — Track queries, click-throughs, zero-result queries.
- [ ] **Faceted search** — Filters by date, channel, content type.

### News Bias
- [ ] **Figure/Entity merging admin action** — Let admins merge duplicate figures. **Depends on:** enough data.
- [ ] **Re-extract mentions with updated pipeline** — Haiku extraction on existing articles. ~$30. **Depends on:** V2 shipped.
- [ ] **Link Figures to Person, Entities to Organization** — Admin action for cross-feature insights.
- [ ] **Event Comparison Across Publications** — Side-by-side framing comparison. **Depends on:** event clustering, V1 data.
- [ ] **Historical Bias Trending** — Publication bias/quality scores over time. **Depends on:** V1 running 2+ months.

### Attribution
- [ ] **Two-tier attribution in prompt** — Tell LLM which sources have full content vs. just URLs.
- [ ] **Admin review flags** — Warnings for posts citing un-crawled sources.

### Technical Debt
- [ ] **API resilience & automatic recovery** — Circuit breakers, automatic retry queue, better failure tracking.
- [ ] **Unify ingest/reingest** — Merge into single idempotent ingestion method.
- [ ] **Investigate Elmendorf thread expansion** — Research incomplete thread pull-down.
- [ ] **GIN index on ContentSource.metadata** — Add when tweet_media_pending queries slow down.
- [ ] **God class decomposition** — PostPromptBuilder (1,667 LOC, partially addressed by Odo PR 1), PostResearchService (1,992 LOC), ThreadIngestionService (1,076 LOC), ContentMediaProcessor (949 LOC). See `docs/designs/ODO_WORKBENCH_TODOS.md` for PPB decomposition details.
- [ ] **Shared HTTP retry concern** — Extract common retry-with-exponential-backoff pattern from PerplexityService, WebSearchService, GrokSearchService into a reusable concern. ~40 LOC. **Effort:** S.

### Memory & Privacy
- [ ] **User memory audit/deletion UI** — Users cannot see or delete memories stored about them. Grace had no way to know a memory existed until the chatbot surfaced it. Add a `/settings/memories` page showing all active memories with delete buttons. **Context:** Cross-user memory attribution bug (fixed in this branch) created a memory on Grace's profile from Forrest's email. Even with the fix, users should be able to review and remove any memory. **Files:** New view under settings, `UserMemory` model already has `active` scope and `supersede_with!`.
- [ ] **Audit existing misattributed memories from email replies** — One-time scan of `UserMemory` records with `source_context: "user_reply:*"` to find cases where `user_reply.from_email` doesn't match `user_reply.user.email_address`. These are memories attributed to the wrong user before the sender attribution fix. **Context:** The bug was in `ResendWebhooksController` — third-party replies to a thread got `user_id` of the original recipient. Any `user_reply` where `from_email ≠ user.email_address` may have misattributed memories. **Start:** `UserReply.joins(:user).where("user_replies.from_email != users.email_address")` then check associated memories.

### Infrastructure
- [ ] **Google OAuth setup** — Add production keys, test flow end-to-end.
- [ ] **Soft delete infrastructure** — Add `deleted_at` to user-owned tables. Required for account deletion.
- [ ] **Delete account feature** — Depends on soft delete.
- [ ] **Spam protection** — Honeypot or Cloudflare Turnstile. Consider layering with IPQS IP reputation (see P1 Security).
- [ ] **Save Opus reasoning traces** — Capture extended thinking during post generation.
- [ ] **PostHog proxy analytics comparison** — Compare PostHog event volume 7 days pre/post proxy deployment to quantify ad-blocker analytics loss (industry average 15-30%). Check PostHog dashboard event counts around deployment date. **Depends on:** PostHog proxy deployed to production (v1.16.6.0).

### Developer Experience
- [ ] **Add Playwright E2E to CI** — Add `e2e` job to `.github/workflows/ci.yml` once local E2E is stable. Needs `npx playwright install chromium --with-deps`, separate test DB (`garryslist_e2e_test`), HTML report artifact upload. `playwright.config.ts` already has CI-aware settings (`retries`, `reuseExistingServer`). **Blocked by:** Playwright E2E setup shipped and stable locally for ~1 week.
- [ ] **Expand E2E to admin approval + payment flows** — Next highest-value E2E flows: admin approves membership -> welcome email, admin approves post -> appears on homepage, Stripe checkout -> membership activates. Extend `TestSupportController` with `POST /test/session` for fast admin auth bypass. **Blocked by:** Playwright E2E setup shipped.
- [x] **Migrate E2E tests to Playwright** — Playwright setup with signup, magic link, and full application flow tests.
- [ ] **Hierarchical log indentation** — Thread-local depth counter for rake task logs.

### Post-Launch
- [ ] **Download my data** — GDPR/CCPA export.
- [ ] **Full phase checkpointing** — Resume Phase 2 if Phase 1 succeeded.
- [ ] **Monitor for >200k token docs** — Multi-step summarizer if needed.
- [ ] **Dependency injection refactor** — Inject dependencies for testability.
- [ ] **Serve modern image formats (WebP/AVIF)** — ~30-50% size reduction with format negotiation.
- [ ] **Affinity-aware image selection** — Pick flattering/unflattering photos based on source affinity scores.
- [ ] **Personalized feed** — User interest matching + feed ranking + AI-curated digest.

## Completed

Items moved here when done. Version-tagged for traceability.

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
