# TODOs

Tracked tasks and future work for Garry's List.

## P0: Blocking

### Social Auth
- [ ] **Same X/LinkedIn account can't connect to a new user** - `SocialConnection` has a unique index on `[provider, uid] WHERE disconnected_at IS NULL`. If user A connected an X account, user B trying to connect the same X account fails silently ("X authentication failed"). Fix: in `x_callback`/`linkedin_callback`, before `create!`, soft-disconnect any OTHER user's active connection with the same `provider + uid`. The most recent connection wins.

### Performance
- [ ] **Homepage fragment caching with precompute job** - Homepage runs 8-10 DB queries per page load with zero caching. Implement Russian Doll fragment caching with a background precompute job. Invalidate on: new post created, post updated, post published/unpublished, post pinned/unpinned. Cache each column section independently. Precompute via `HomepageCacheJob` triggered by `after_commit` callbacks on Post.
- [ ] **Post page caching** - Individual post pages should be fragment cached. Invalidate on: post content update, new comment added, comment deleted. Cache the post body and sidebar independently. High-traffic pages (linked from social media) need sub-10ms response times.

## In Progress

### Admin UI
- [ ] **Copy buttons for prompt/response** - Add one-click copy buttons to the generation prompt and LLM response textareas in admin edit page
- [ ] **Collapsible prompt/response sections** - They're big (800px tall), could collapse by default and expand on click
- [ ] **Progress indicator for reingest** - Show what's happening during reingest (fetching tweets... crawling articles... regenerating...)
- [ ] **Bulk actions on pending posts** - Approve/reject multiple posts at once from the pending queue
- [ ] **Post preview** - See how the post will look on the public site before publishing
- [ ] **Diff view for regenerate** - Show what changed between old/new content after regeneration
- [ ] **Drag-and-drop photo upload** - Add ability to drag-and-drop new photos into the photos area on admin edit post page, and easily set new featured image
- [ ] **Browse unknown failures** - Add a stack/list in admin processing runs view to browse all ProcessingOutcomes with outcome="unknown_failure". These indicate timeout/DB issues mid-write that need investigation.

### Eval Tests
- [x] **Featured image selection eval test** - DONE: Created `test/evals/cases/post_generation/featured_image_selection.yml` using bundle 10001 (UC Regents SAT)
- [ ] **Analyze meta.confusion from LLM responses** - Both Phase 1 and Phase 2 have a 'meta' field in their response JSON. Run generator on multiple drafts, collect all meta.confusion feedback, and identify 10 improvements needed for prompts/data. Add 'meta' response to Phase 1 if not already present.
- [x] **Verbatim quote flow evals** - DONE: Added `summarization_eval_test.rb` and verbatim flow tests (stage1_uses_verbatim, stage2_preserves_verbatim, stage1_expands_sections)

### RAG & Chat
- [ ] **Worthiness-aware RAG** - Use XPost worthiness classification to filter what goes into RAG and/or what SearchKnowledgeTool returns in chat. Prevent low-quality/off-topic content from polluting search results.
- [ ] **Media content in RAG** - Video transcripts, image OCR text, and visual descriptions are stored in ContentMedia but NOT embedded for search. Need to create ContentChunks for media content so it's searchable. Option: add `content_media_id` to ContentChunk, let SearchKnowledgeTool return media objects that the LLM can traverse (e.g., get parent ContentSource, related bundle). Related to PDF/document support below.

### X Block List Sync
- [x] **Live block list fetch via X API** - `blocklist:sync` rake task pulls blocked accounts from X API. Stores encrypted OAuth tokens, auto-refreshes, streams pages with idempotent upsert. (v0.16.5.0)

### Channels
- [ ] **Add region channels** - Add a `region` channel_type with initial channels: SF, LA, San Diego, Sacramento. Posts should be taggable by region so users can filter by geography.

### Content Ingestion
- [ ] **Archive fallback for paywalled sites** - When Firecrawl fails on paywalled sites (NYTimes, WSJ, etc.), try archive.is or archive.org/web as fallback to get article content
- [x] **YouTube transcript fetching** - DONE: YouTubeTranscriptService via Supadata API. Creates ContentSource with transcript in raw_content. Auto-detected by UrlContentFetcher.
- [x] **PDF/document support** - DONE: PdfExtractionService via Mistral OCR. Extracts text + charts/graphs as ContentMedia. Auto-detected by UrlContentFetcher.

### Developer Experience
- [ ] **Hierarchical log indentation** - Track call depth in rake tasks and indent logs accordingly (XPost=0, ContentSource=2, ContentMedia/TweetLink=4, etc.). Use thread-local depth counter or pass through method calls.
- [ ] **Save Opus 4.5 reasoning traces** - Capture and store the extended thinking/reasoning traces from Opus 4.5 during post generation. Would enable debugging LLM decisions, understanding why certain editorial choices were made, and potentially improving prompts based on reasoning patterns.

### Post Display
- [x] **Featured image captions & credits** - DONE: Phase 1 outline now includes `featured_media_caption` with source attribution. Displayed via Post#image_caption.
- [ ] **Video max-height constraint** - Add 70vh max-height to inline videos (like we did for images at 80vh) to prevent tall videos from taking over the viewport. Test case: http://localhost:3000/posts/california-s-juvenile-justice-reforms-created-this-chaos

### Technical Debt
- [ ] **Replace OpenAI embeddings with ZeroEntropy** - OpenAI embedding API rate limits are breaking RAG search entirely (429 errors → silent nil → "No results found" for all queries). EmbeddingService retry logic is too short (max 8s) and doesn't respect Retry-After headers. Options: (1) ZeroEntropy ($50/mo, hybrid BM25+vector+reranking, managed infra), (2) Voyage AI (MongoDB-owned, similar pricing to OpenAI), (3) Local embeddings (Ollama + nomic-embed-text, free but slower). ZeroEntropy preferred for hybrid retrieval quality + no rate limits. Would require re-embedding all 12k+ chunks.
- [x] **Duplicate video transcribe bug** - FIXED: Root cause was `video_transcribe_safely` calling `media.processing_transcription?` which didn't exist (should be `status_processing_transcription?` due to enum prefix). This caused errors to be swallowed, videos not marked complete, and same video re-queued each pass. Fixed by: (1) correcting method name, (2) making VideoTranscriber raise on error instead of returning `:error`, (3) ensuring all `*_safely` methods re-raise for proper ProcessingOutcome tracking.
- [ ] **Cleanup TweetIngestionJob dead code** - ProcessJob is now the unified pipeline. TweetIngestionJob is deprecated but still has tests and documentation references. Tasks: delete TweetIngestionJob + tests, update CLAUDE.md pipeline docs, archive SPEEDING_UP_CONCURRENCY.md, update CLAUDE-EVOLUTION.md. Check all `grep TweetIngestionJob` results.
- [ ] **API resilience & automatic recovery** - Multiple external APIs (X, Firecrawl, OpenAI Whisper, Anthropic Claude, S3) can fail at any point in the pipeline. Current state: adapter-level retry with exponential backoff, job-level retry (3 attempts), manual resync via BundleResyncJob. Consider: circuit breakers, automatic retry queue for failed items, better status tracking (which step failed), alerting on repeated failures.
- [ ] **Concurrency v3: Bundle completeness tracking** - Need a system to track when "all tasks are done or errored" for a bundle/XPost. This unlocks **parallel content scraping**: instead of synchronous Firecrawl → download → OCR → transcribe, spawn all jobs in parallel and only proceed to generation when complete. Massive speedup for user-facing generation/regeneration/reingest. Options: (1) Reference counting with DB (pending_task_count column, decrement on complete), (2) Redis-based tracking, (3) Job dependency graph (SolidQueue's `concurrency_controls`?). Also fixes the incomplete bundle linking issue in PostContentAdderService.
- [ ] **BIG REFACTOR: Fold ThreadIngestionService into ParallelContentProcessor** - Currently ThreadIngestionService does SYNCHRONOUS URL crawling/media processing during Step 1 (ingest). This is why ingestion takes 6+ minutes for threads with multiple URLs. The fix: Split into two phases: (1) DISCOVER - recursively discover all tweets, URLs, media to process, (2) PARALLEL PROCESS - process everything in parallel batches via ParallelContentProcessor. ThreadIngestionService should only handle the discovery/relationship building, then hand off to parallel processing. This would dramatically speed up ingestion.
- [ ] **Investigate Elmendorf thread expansion** - Research why the full thread by @Elmendorf wasn't properly pulled down for http://localhost:3000/posts/sf-s-permitting-miracle-has-a-name-lurie - thread context may be incomplete
- [x] **Quoted tweet media expansion** - FIXED: XPost.retrieve now detects incomplete expansion data and fetches full tweet from API to get media
- [ ] **Unify ingest/reingest into one idempotent method** - Currently two separate code paths; consider merging into a single idempotent ingestion method that handles both fresh ingest and refresh
- [ ] **Better error display for failed posts** - Show more context about why generation failed in admin UI
- [ ] **Full URL processing consolidation** - Move ALL URL processing logic to `UrlContentFetcher`, making `ThreadIngestionService.crawl_url` a thin wrapper that only handles tweet-specific concerns (TweetLink creation, bundle management). Would eliminate duplicate caching/dedup logic and make UrlContentFetcher the single source of truth for URL → ContentSource conversion. See v0.13.4 refactor notes.

## Pre-Launch (P2)

### RAG & Post Generation
- [ ] **Investigate entity search and RAG as a tool** - RAG is not really helping enough - the search results aren't adding value to post generation. Need to investigate: (1) Is entity-first search actually happening? (2) Are search results being used in the final post? (3) Should RAG be a more prominent tool in the research phase? Consider: auditing tool_log for search patterns, adding assertions for RAG result usage, investigating whether SearchKnowledgeTool is being called with entity names before concept queries.

### Testing
- [ ] **Expand PostReingestJob tests** - Add tests for 4-step pipeline execution, graceful timeout handling, and status tracking

### Infrastructure
- [ ] **Soft delete infrastructure** - Add `deleted_at` to user-owned tables. Create SoftDeletable concern. Required for account deletion.
- [ ] **Delete account feature** - Depends on soft delete. Add to account settings.
- [ ] **Google OAuth setup** - Add production keys, test flow end-to-end
- [ ] **Email delivery (Resend)** - Config + DNS records for transactional email
- [x] **Rate limiting** - rack-attack for chat API (20/min), signups (5/hr)
- [ ] **Health check endpoint** - `GET /health` for Fly.io monitoring
- [ ] **Error pages** - Styled 404.html and 500.html with bear logo
- [ ] **Favicon** - Generate from logo

## Post-Launch (P3)

- [ ] **Email digests** - Daily/weekly personalized summary
- [ ] **Analytics (PostHog)** - Product analytics
- [ ] **Spam protection** - Honeypot or Cloudflare Turnstile
- [ ] **Sentry error tracking** - Error monitoring
- [ ] **Download my data** - GDPR/CCPA export
- [ ] **Full phase checkpointing** - Resume Phase 2 if Phase 1 succeeded (avoids re-running research on regeneration failures)
- [ ] **Monitor for >200k token docs** - Build multi-step summarizer if docs exceeding token limit become frequent
- [ ] **Dependency injection refactor** - Inject dependencies instead of direct instantiation in services for better testability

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

### Attribution Improvement
- [x] **Generation cites Related Context sources** - FIXED: Added mandatory citation instruction to post_prompt_builder.rb. Eval test verified.
- [ ] **Two-tier attribution in prompt** - Explicitly tell LLM which sources have full content vs. just URLs
- [ ] **Admin review flags** - Show warnings in admin UI for posts citing un-crawled sources

## Completed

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

### v0.7.1
- [x] LLM-powered personalized feed
- [x] User profile integration
- [x] Smart caching (1-hour per-user)

### v0.7.0
- [x] Homepage chat widget
- [x] Passwordless onboarding
- [x] Gated signup flow
