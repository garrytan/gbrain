# Garry's Tweets Import Project

**Date:** January 24, 2026
**Status:** Complete

## Objective

Import Garry's complete Twitter archive (~9,600 tweets) into the Garry's List platform, filtered to political/civic content only, with full context (threads, quotes, linked articles) for use in personalized feeds and RAG search.

## Final Results

```
ContentSources:     4,155 tweets
ContentBundles:     625 bundles (threads + singles)
ContentChunks:      4,155 with 1536-dim embeddings
Crawled Articles:   535 URLs
Media Files:        834 uploaded to S3
OCR Processed:      ~675 images
```

Seed files exported to: `db/seeds/garrytan_tweets/`

## Data Sources

- **Twitter Archive:** `/Users/garrytan/Downloads/twitter-2026-01-23-b582f54c46fd74bba044e7ff4e171b4df7cabf1f2d5cee17beaf25bf4465b817/`
  - `data/tweets.js` - Standard tweets (~9,600)
  - `data/note-tweet.js` - Long-form Twitter Notes (~284)
  - `data/account.js` - Account metadata (username, user_id, display_name)

## Pipeline Stages

| Stage | Task | Description | Status |
|-------|------|-------------|--------|
| 1a | Filter | LLM classification (Claude Sonnet) to identify political/civic content | Complete |
| 1b | Import | Create ContentSources for filtered tweets | Complete |
| 3a | Enrich Threads | Fetch conversation_id from X API for thread context | Complete (82%) |
| 3b | Fetch Quotes | Fetch quoted tweet content + their threads | Complete |
| 4a | Crawl URLs | Fetch linked articles via Firecrawl | Complete (535 URLs) |
| 4b | Import Media | Download tweet media to S3 | Complete (834 files) |
| 4c | Download Images | Download og:image from articles | Complete (113 images) |
| 4d | Run OCR | Extract text from images | Complete (~675 images) |
| 5 | Build Bundles | Create ContentBundles grouping related content | Complete (625 bundles) |
| 6 | Export Seeds | Generate db/seeds for reproducible deployment | Complete |

## Key Decisions

### Politics Filter (LLM Classification)
- Used Claude Sonnet 4.5 to classify each tweet
- **Include:** Housing policy, zoning, YIMBY/NIMBY, SF/CA politics, civic engagement, elections, crime policy, education policy, tech regulation affecting citizens
- **Exclude:** YC/startup advice, venture capital, founder content, personal life, pure tech commentary
- Result: 4,123 political tweets from 9,632 total (43%)

### Thread Context
- Replies need conversation_id to link to parent tweets
- Self-reply threads (tweetstorms) are detected and grouped
- X API Basic tier was too slow (15 req/15 min = 52 hours)
- Upgraded to Pro tier ($5k/mo) for 900 req/15 min
- Final: 82% of tweets have conversation_id

### Quote Tweet Handling
- 1,660 quote tweets need the quoted content fetched
- Fetch quoted tweet + its thread (if any) + linked URLs
- Limited to 1 level deep (no recursive quote-of-quote)

### Rate Limit Strategy
- Exponential backoff for transient errors (2s -> 4s -> 8s)
- Wait for actual reset time when rate limited
- 1 second delay between requests on Pro tier

## Reusable Pipeline

**The archive import pipeline is now account-agnostic.** It extracts username, user_id, and display_name from the archive's `account.js` file automatically.

### Import Any Twitter Archive

```bash
# Full import (auto-detects account from archive)
bin/rails 'twitter_archive:import[/path/to/archive]'

# With all enrichment enabled
CRAWL_URLS=1 ENRICH_CONTEXT=1 X_API_TIER=pro bin/rails 'twitter_archive:import[/path/to/archive]'
```

### Run Individual Stages

```bash
bin/rails twitter_archive:enrich_context           # Thread context via X API
bin/rails twitter_archive:fetch_quotes             # Quoted tweet content
bin/rails twitter_archive:crawl_urls               # Linked articles via Firecrawl
bin/rails twitter_archive:import_media             # Tweet media to S3
bin/rails twitter_archive:download_article_images  # Article og:images
bin/rails twitter_archive:run_ocr                  # OCR on images
bin/rails twitter_archive:build_bundles            # Create ContentBundles
bin/rails 'twitter_archive:export_seeds[username]' # Export to seeds (default: garrytan)
bin/rails 'twitter_archive:verify[username]'       # Check results (default: garrytan)
```

### Output Structure

Seeds are exported to `db/seeds/{username}_tweets/`:
- `content_sources.json` - Tweet data with metadata
- `content_bundles.json` - Thread/bundle groupings
- `content_chunks.json` - Text chunks with embeddings
- `{username}_tweets.rb` - Loader script

## Services

| Service | Purpose |
|---------|---------|
| `TwitterArchiveImportService` | Parse tweets.js with date/engagement filters |
| `NoteTweetImportService` | Parse note-tweet.js (long-form posts) |
| `TwitterArchiveIngestionService` | Create ContentSources (accepts username, user_id, display_name) |
| `PoliticsFilterService` | LLM classification for political content |
| `ArchiveContextEnricher` | Fetch thread context via X API |
| `ArchiveQuoteFetcher` | Fetch quoted tweet content |
| `ArchiveUrlCrawler` | Crawl linked URLs via Firecrawl |
| `ArchiveMediaImporter` | Import tweet media to S3 |
| `ArticleImageDownloader` | Download article og:images |
| `MediaTextExtractor` | OCR on images |
| `ArchiveBundleBuilder` | Build ContentBundles for threads |
| `GarryTweetSeedExporter` | Export to seed files (accepts username param) |
| `ArchiveImportLogger` | Progress tracking with ETA |

## Rake Tasks

All tasks in `lib/tasks/twitter_archive.rake`:

| Task | Description |
|------|-------------|
| `twitter_archive:import[path]` | Full pipeline (auto-detects account) |
| `twitter_archive:preview[path]` | Stats without importing |
| `twitter_archive:enrich_context` | Thread enrichment only |
| `twitter_archive:fetch_quotes` | Quote tweet fetching only |
| `twitter_archive:crawl_urls` | URL crawling only |
| `twitter_archive:import_media` | Media import to S3 |
| `twitter_archive:download_article_images` | Article og:image download |
| `twitter_archive:run_ocr` | OCR on all images |
| `twitter_archive:run_ocr_parallel` | OCR with 5 parallel workers |
| `twitter_archive:build_bundles` | Bundle building only |
| `twitter_archive:export_seeds[username]` | Seed export (default: garrytan) |
| `twitter_archive:verify[username]` | Check import results |
| `twitter_archive:cleanup_existing` | Remove non-political tweets |
| `twitter_archive:sample_classify[path,count]` | Test politics filter |

## Logs

All logs in `log/twitter_archive/`:
- `import_main.log` - Main orchestration log
- `stage1_filter.log` - Politics classification log
- `stage1_import.log` - ContentSource creation log
- `stage3_enrich.log` - Thread enrichment log
- `stage3b_quotes.log` - Quote fetching log
- `media_import.log` - Media import log
- `article_images.log` - Article image download log
- `media_ocr.log` - OCR processing log
- `progress.json` - Machine-readable progress tracking

## Graceful Shutdown

All long-running tasks support graceful shutdown via kill files:

```bash
# Stop specific job
touch tmp/.kill.ocr           # Stop OCR
touch tmp/.kill.enricher      # Stop thread enrichment
touch tmp/.kill.quotes        # Stop quote fetching
touch tmp/.kill.crawler       # Stop URL crawling
touch tmp/.kill.images        # Stop article image download
touch tmp/.kill.media_import  # Stop media import

# Stop ALL jobs
touch tmp/.kill
```

## Costs

- **Anthropic (LLM filter):** ~$30 for 9,600 classifications
- **OpenAI (embeddings):** ~$5-10 for chunking
- **X API Pro tier:** $5,000/month (used for ~2 hours)
- **Firecrawl:** ~$5-10 for URL crawling
- **Claude Vision (OCR):** ~$5-10 for 675 images

## Loading Seeds

To load seeds on a fresh database:

```bash
bin/rails runner "load 'db/seeds/garrytan_tweets.rb'"
```

Or add to `db/seeds.rb`:
```ruby
load Rails.root.join("db/seeds/garrytan_tweets.rb")
```
