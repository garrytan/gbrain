# Refactoring & Cleanup Plan

**Created**: 2026-01-25
**Status**: Phase 4 Complete
**Goal**: DRY up codebase, improve test coverage, consolidate patterns

## Progress
- [x] Phase 1: Extract Shared Concerns (BatchProcessor, LlmResponseParser)
- [x] Phase 2: Standardize LLM Client (all services use LlmClient)
- [x] Phase 3: Centralize Config (config/constants.yml + AppConstants)
- [x] Phase 4: Break Up Large Services (4 services extracted)
- [x] Phase 5: Unit Tests (759 tests passing)
- [x] Phase 6: Eval Tests (26/26 chat evals passing)

---

## Current State

| Metric | Value |
|--------|-------|
| Total tests | 759 (0 failures, 0 errors) |
| Services with tests | Majority covered |
| Chat tools with tests | All major tools covered |
| Extracted services | 4 (ChatContextBuilder, PostPromptBuilder, TweetLinkCreator, TweetUrlCrawler) |

---

## Phase 1: Extract Shared Concerns

### 1.1 Create `BatchProcessor` Concern

**Problem**: 7 services duplicate progress logging, ETA calculation, and duration formatting.

**Files affected**:
- `article_image_downloader.rb`
- `channel_classification_service.rb`
- `media_text_extractor.rb`
- `archive_import_logger.rb`
- `archive_context_enricher.rb`
- `archive_media_importer.rb`
- `archive_quote_fetcher.rb`

**Extract to** `app/services/concerns/batch_processor.rb`:
- `format_duration(seconds)` - standardize on `.round`
- `log_progress(index, total, start_time)` - unified format
- `calculate_eta(index, total, elapsed)` - single implementation
- `with_file_logging(filename, &block)` - file + stdout logging pattern

**Lines saved**: ~150

---

### 1.2 Create `LlmResponseParser` Concern

**Problem**: 4+ services parse JSON from LLM responses with markdown code block removal.

**Files affected**:
- `affinity_score_agent.rb` (line 182)
- `politics_filter_service.rb` (line 169)
- `channel_classification_service.rb` (line 204)
- `feed_generator_agent.rb`

**Extract to** `app/services/concerns/llm_response_parser.rb`:
- `parse_json_response(content, default: {})` - strips markdown, parses, handles errors

**Lines saved**: ~40

---

### 1.3 Create `RetryWithBackoff` Concern

**Problem**: 4 services implement custom retry logic with exponential backoff.

**Files affected**:
- `archive_quote_fetcher.rb`
- `archive_context_enricher.rb`
- `x_api_service.rb`
- `chat_tools/set_address_tool.rb`

**Extract to** `app/services/concerns/retry_with_backoff.rb`:
- `with_retry(max_attempts:, base_delay:, &block)`
- Handle rate limit detection
- Configurable max delay cap

**Lines saved**: ~60

---

## Phase 2: Standardize LLM Client Usage

### 2.1 Audit Current Usage

| Service | Current Pattern | Target |
|---------|-----------------|--------|
| `feed_generator_agent.rb` | `Anthropic::Client.new` | `LlmClient` |
| `post_worthiness_evaluator.rb` | `Anthropic::Client.new` | `LlmClient` |
| `profile_summary_service.rb` | `Anthropic::Client.new` | `LlmClient` |
| `media_text_extractor.rb` | `Anthropic::Client.new` | `LlmClient` |
| `post_generation_service.rb` | `Anthropic::Client.new` | `LlmClient` |
| `politics_filter_service.rb` | `LlmClient` | ✓ Already correct |
| `channel_classification_service.rb` | `LlmClient` | ✓ Already correct |
| `affinity_score_agent.rb` | `LlmClient` | ✓ Already correct |

### 2.2 Update Services

Migrate all services to use `LlmClient.new(adapter: AnthropicAdapter.new(model: MODEL))` pattern for consistency.

---

## Phase 3: Extract Configuration Constants ✅ COMPLETE

**Created**: `config/constants.yml` + `config/initializers/constants.rb`

Access via `AppConstants.chunk_size`, `AppConstants.batch_processing[:classifier_batch_size]`, etc.

**What was centralized**:
- Chunking: `chunk_size` (300), `chunk_overlap` (50) - used by ContentIngestionService, BlogPostRagService
- Batch processing: `classifier_batch_size` (15) - used by XPostClassifierService
- Rate limiting: `default_delay`, `max_retries`, `backoff_multiplier` - documented for future use
- Models: Reference only (canonical source remains AnthropicAdapter::MODEL_*)

**Files updated**:
- `content_ingestion_service.rb` - now uses `AppConstants.chunk_size`
- `blog_post_rag_service.rb` - now uses `AppConstants.chunk_size`
- `x_post_classifier_service.rb` - now uses `AppConstants.batch_processing[:classifier_batch_size]`
- `politics_filter_service.rb` - removed unused `BATCH_SIZE` constant (dead code)

---

## Phase 4: Break Up Large Services ✅ COMPLETE

**Extracted on 2026-01-25**

### Results Summary

| Service | Before | After | Extracted To |
|---------|--------|-------|--------------|
| ThreadIngestionService | 522 | 405 | TweetUrlCrawler (~100), TweetLinkCreator (~45) |
| PostGenerationService | 443 | 177 | PostPromptBuilder (~230) |
| ChatResponderService | 472 | 275 | ChatContextBuilder (~205) |
| ContentMediaProcessor | 510 | 510 | (skipped - cohesive domain) |

**New services created:**
- `app/services/tweet_url_crawler.rb` - URL crawling and ContentSource creation
- `app/services/tweet_link_creator.rb` - TweetLink creation and URL collection
- `app/services/post_prompt_builder.rb` - Prompt formatting for post generation
- `app/services/chat_context_builder.rb` - User/profile context building for chat

### 4.1 `ThreadIngestionService` (522 → 405 lines) ✅

**Extracted:**
- `TweetUrlCrawler` - `crawl_all`, `crawl_linked_url`, `determine_source_type`
- `TweetLinkCreator` - `create`, `collect_urls`

### 4.2 `PostGenerationService` (443 → 177 lines) ✅

**Extracted:**
- `PostPromptBuilder` - `build`, `format_linked_articles`, `format_available_tweets`, `format_available_links`, `format_available_images`

### 4.3 `ChatResponderService` (472 → 275 lines) ✅

**Extracted:**
- `ChatContextBuilder` - `build_user_context`, `build_profile_context`, `build_greeting_instruction`, `format_district_label`, `lookup_supervisor_info`, `user_in_sf?`

### 4.4 `ContentMediaProcessor` (510 lines) - SKIPPED

Cohesive single-domain service. All methods relate to media processing.

---

## Phase 5: Test Coverage

### 5.1 Priority 1: Core Infrastructure (Week 1)

| Service | Why Critical |
|---------|-------------|
| `llm_client.rb` | Used by everything |
| `anthropic_adapter.rb` | Core LLM integration |
| `content_ingestion_service.rb` | All content flows through |
| `embedding_service.rb` | RAG depends on it |

### 5.2 Priority 2: Content Pipeline (Week 2)

| Service | Why Critical |
|---------|-------------|
| `politics_filter_service.rb` | Pipeline stage 1 |
| `content_media_processor.rb` | Media handling |
| `content_bundle_builder.rb` | Bundle assembly |
| `content_bundle_formatter.rb` | AI context formatting |

### 5.3 Priority 3: Archive Services (Week 3)

| Service | Why Critical |
|---------|-------------|
| `archive_context_enricher.rb` | Thread enrichment |
| `archive_quote_fetcher.rb` | Quote fetching |
| `archive_url_crawler.rb` | URL crawling |
| `archive_media_importer.rb` | Media import |

### 5.4 Priority 4: Chat Tools (Week 4)

| Tool | Why Critical |
|------|-------------|
| `candidate_lookup_tool.rb` | Election info |
| `endorsements_lookup_tool.rb` | Endorsement data |
| `measure_lookup_tool.rb` | Ballot measures |
| `my_ballot_tool.rb` | User ballots |

### 5.5 Model Tests

**Missing model tests**:
- `ContentChunk` - embedding validation
- `ContentMedia` - S3 integration
- `Comment` - threading, visibility
- `DonationReceipt` - verification flow

---

## Phase 6: Eval Tests for LLM Services

### 6.1 Services Needing Evals

| Service | What to Test |
|---------|-------------|
| `PostGenerationService` | Output structure, title quality, TLDR accuracy |
| `PostWorthinessEvaluator` | Correctly identifies civic content |
| `PoliticsFilterService` | Filters non-political accurately |
| `ChannelClassificationService` | Correct channel assignment |
| `AffinityScoreAgent` | Score consistency |
| `FeedGeneratorAgent` | Feed relevance |

### 6.2 Eval Structure

```
test/evals/
├── cases/
│   ├── post_generation/
│   │   ├── civic_thread.yml
│   │   ├── quote_tweet.yml
│   │   └── linked_article.yml
│   ├── worthiness/
│   │   ├── political_tweet.yml
│   │   ├── personal_tweet.yml
│   │   └── edge_cases.yml
│   └── channel_classification/
│       ├── housing_content.yml
│       ├── public_safety_content.yml
│       └── multi_channel.yml
```

---

## Execution Order

| Phase | Scope | Estimated Impact |
|-------|-------|------------------|
| 1 | Extract concerns | -250 lines duplication |
| 2 | Standardize LLM | Consistency, easier mocking |
| 3 | Centralize config | Single source of truth |
| 4 | Break up services | Maintainability |
| 5 | Unit tests | 59% → 85% coverage |
| 6 | Eval tests | LLM behavior verified |

---

## Success Metrics

- [x] No duplicate `format_duration` implementations
- [x] All LLM calls go through `LlmClient`
- [x] All constants in `config/constants.yml`
- [x] Large services broken up (ThreadIngestionService 405, PostGenerationService 177, ChatResponderService 275)
- [x] Test coverage: 569 tests passing
- [x] Eval tests: 26/26 chat evals passing

---

## Notes

- Don't break working code for aesthetic reasons
- Each phase should be a separate PR
- Run full test suite after each change
- Update CLAUDE.md with new patterns as they're established
