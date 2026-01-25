# Maintenance Guide

Operational tasks, troubleshooting, and ongoing maintenance. For initial setup, see `README.md`.

## Cron Jobs (Solid Queue)

Recurring tasks are defined in `config/recurring.yml` and managed by Solid Queue.

| Job | Schedule | Description |
|-----|----------|-------------|
| `XSyncAllJob` | Every hour at :00 | Sync all active X accounts |
| `NewsCrawlJob` | Every 6 hours at :30 | Crawl news publication RSS feeds |
| `SolidQueue::Job.clear_finished_in_batches` | Every hour at :12 | Clean up completed jobs |

### X Sync Pipeline

The hourly sync triggers a full content pipeline:

```
XSyncAllJob (hourly)
    ↓
XIngestionJob (per active XAccount)
    ↓
ThreadIngestionService.ingest_tweet_with_context()
  - Creates ContentSources for tweets
  - Fetches thread/quote/repost context
  - Crawls URLs via Firecrawl
  - Downloads media + OCR
  - Creates ContentBundle
    ↓
ContentBundle callbacks (after_create_commit)
  - ClassifyContentJob (channel classification)
  - EvaluatePostWorthinessJob (if @garrytan)
    ↓
EvaluatePostWorthinessJob (if worthy)
    ↓
GeneratePostFromBundleJob
  - PostGenerationService.generate!
  - Creates draft Post with featured image
```

### Managing Active Accounts

Only **active** X accounts are synced. Currently only @garrytan is active:

```bash
# List accounts with status
bin/rails runner "XAccount.pluck(:username, :active).each { |u, a| puts \"#{u}: #{a}\" }"

# Activate/deactivate an account
bin/rails runner "XAccount.find_by(username: 'garrytan').update!(active: true)"
bin/rails runner "XAccount.find_by(username: 'growsf').update!(active: false)"
```

### Manual Sync

```bash
# Sync all active accounts now
bin/rails runner "XSyncAllJob.perform_now"

# Sync specific account with verbose output
bin/rails runner "XIngestionJob.perform_now(XAccount.find_by(username: 'garrytan').id, verbose: true)"
```

### Viewing Scheduled Jobs

```bash
# Check recurring task schedule
bin/rails runner "puts YAML.load_file('config/recurring.yml')['production'].keys"

# Check pending jobs
bin/rails runner "puts SolidQueue::Job.where(finished_at: nil).count"
```

## Rake Tasks

### X (Twitter) Sync
```bash
bin/rails x:sync_all                    # Sync all active X accounts
bin/rails x:sync[garrytan]              # Sync specific account (Basic tier, last 7 days)
bin/rails 'x:full_sync[garrytan,2026-01-01]'  # Pro tier full archive since date
bin/rails 'x:cleanup_non_political[garrytan,2026-01-01]'  # Remove non-political tweets
bin/rails x:list                        # List accounts with status
bin/rails x:add[username,org_slug]      # Add new account to track
bin/rails x:remove[username]            # Remove account
bin/rails x:test                        # Test API connection
bin/rails x:score_all                   # Score all unscored content
```

**Pro tier features** (`x:full_sync`):
- Full archive search (no 7-day limit)
- Pagination (fetches all tweets, not just 100)
- Politics filter (only imports civic/political content for @garrytan)
- Media download + OCR
- Repost handling (creates sources for original tweets)

### Publications Sync
```bash
bin/rails publications:list             # List publications with article counts
bin/rails publications:sync[slug]       # Sync single publication
bin/rails publications:sync_all         # Sync all active publications
bin/rails publications:analyze[slug]    # Preview URL discovery
```

### Content Maintenance
```bash
bin/rails content_sources:canonicalize_urls  # Normalize URLs, merge duplicates
bin/rails content_sources:find_duplicates    # Find potential duplicates
```

### Twitter Archive Import

```bash
# Twitter Archive Import (full pipeline)
bin/rails "twitter_archive:import[/path/to/archive]"

# With optional stages
CRAWL_URLS=1 ENRICH_CONTEXT=1 X_API_TIER=pro bin/rails "twitter_archive:import[/path]"

# Individual stages (can run independently)
bin/rails twitter_archive:enrich_context    # Fetch thread context from X API
bin/rails twitter_archive:fetch_quotes      # Fetch quoted tweet content
bin/rails twitter_archive:crawl_urls        # Crawl external URLs via Firecrawl
bin/rails twitter_archive:build_bundles     # Create ContentBundles
bin/rails twitter_archive:export_seeds      # Export to db/seeds/garry_tweets/

# Utilities
bin/rails twitter_archive:preview[/path]    # Stats without importing
bin/rails twitter_archive:verify            # Check import results
bin/rails twitter_archive:cleanup_existing  # Remove non-political tweets (interactive)
FORCE=1 bin/rails twitter_archive:cleanup_existing  # Skip confirmation
```

### Media Import & Processing

```bash
# Import tweet media from archive to S3
bin/rails twitter_archive:import_media      # Upload images/videos to S3
# Log: log/twitter_archive/media_import.log

# Download article featured images (og:image)
bin/rails twitter_archive:download_article_images  # Download og:image from articles
bin/rails twitter_archive:verify_article_images    # Check which articles have images
# Log: log/twitter_archive/article_images.log

# Run OCR on images (extracts text using Claude Vision)
bin/rails twitter_archive:run_ocr           # Extract text from all images
# Log: log/twitter_archive/media_ocr.log
```

**Media Storage:**
- All media stored in S3 bucket: `garryslist-public`
- S3 key format: `content_media/{source_id}.{ext}`
- `source_id` is Twitter media_id (tweets) or UUID (articles)
- Stable keys allow seed export/import across machines

### Database

```bash
bin/rails db:seed                    # Load all seeds
bin/rails db:reset                   # Drop, create, migrate, seed
```

## Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `X_API_TIER` | X API tier for rate limiting | `basic`, `pro` |
| `ENRICH_CONTEXT` | Enable thread enrichment in import | `1` |
| `CRAWL_URLS` | Enable URL crawling in import | `1` |
| `FORCE` | Skip confirmation prompts | `1` |

## Logs

All logs in `log/twitter_archive/`:

| File | Purpose |
|------|---------|
| `progress.json` | Machine-readable progress (check with `cat`) |
| `stage1_filter.log` | LLM classification results |
| `stage1_import.log` | ContentSource creation |
| `stage3_enrich.log` | Thread enrichment |
| `stage3b_quotes.log` | Quote fetching |
| `import_main.log` | Main orchestration |

### Monitoring Long-Running Tasks

```bash
# Watch progress
tail -f log/twitter_archive/stage3_enrich.log

# Check progress JSON
cat log/twitter_archive/progress.json | jq .

# Check remaining items
bin/rails runner "
puts ContentSource.where(source_type: :tweet)
  .where(\"metadata->>'source' LIKE ?\", 'twitter_archive%')
  .where(conversation_id: nil).count
"
```

## Troubleshooting

### X API Rate Limits

**Symptoms:** Log shows "Rate limited. Waiting Xs for window reset..."

**Cause:** Hit the 15-minute rate limit window.

**Solutions:**
1. Wait it out - the code auto-retries after the reset
2. Upgrade tier (`X_API_TIER=pro`) for higher limits:
   - Free: 15 req/15 min
   - Basic ($100/mo): ~100 req/15 min
   - Pro ($5k/mo): ~900 req/15 min

### Import Crashed Mid-Way

**Recovery:**
1. Check progress: `cat log/twitter_archive/progress.json`
2. Just re-run the task - it's idempotent (skips already-processed items)
3. Check `RECOVERY_NOTES.md` in `log/twitter_archive/` or `data_science/garrys_tweets/`

### Foreign Key Errors on Delete

**Symptoms:** `PG::ForeignKeyViolation` when deleting ContentSource

**Cause:** Related records in ContentBundle, ContentBundleItem, or TweetLink

**Solution:** Delete in order:
```ruby
source = ContentSource.find(id)
ContentBundle.where(root_content_source: source).destroy_all
ContentBundleItem.where(content_source: source).destroy_all
TweetLink.where(tweet: source).or(TweetLink.where(linked_content: source)).destroy_all
source.destroy!
```

### LLM Classification Errors

**Symptoms:** Politics filter returning unexpected results

**Debug:**
```bash
# Test classification on sample tweets
bin/rails "twitter_archive:sample_classify[/path/to/archive,20]"
```

**Tune:** Edit `app/services/politics_filter_service.rb` SYSTEM_PROMPT

### Embeddings Not Generated

**Symptoms:** ContentChunks missing or empty embeddings

**Fix:**
```ruby
# Re-ingest a source
source = ContentSource.find(id)
ContentIngestionService.new(source).ingest
```

### Bundles Not Building Correctly

**Check relationships:**
```ruby
source = ContentSource.find(id)
puts "conversation_id: #{source.conversation_id}"
puts "parent: #{source.parent_content_source_id}"
puts "relationship: #{source.relationship_type}"
puts "tweet_type: #{source.metadata['tweet_type']}"
```

**Rebuild bundles:**
```bash
# Delete existing and rebuild
bin/rails runner "ContentBundle.destroy_all"
bin/rails twitter_archive:build_bundles
```

## API Costs Reference

| Service | Cost | Notes |
|---------|------|-------|
| Anthropic (Claude) | ~$0.003/classification | Politics filtering |
| OpenAI | ~$0.0001/1K tokens | Embeddings |
| X API Basic | $100/month | 100 req/15 min |
| X API Pro | $5,000/month | 900 req/15 min |
| Firecrawl | ~$0.01/page | URL crawling |

## Health Checks

```bash
# Overall content stats
bin/rails twitter_archive:verify

# Check for orphaned records
bin/rails runner "
puts 'Tweets without bundles: ' + ContentSource.where(source_type: :tweet)
  .where.not(id: ContentBundleItem.select(:content_source_id)).count.to_s
puts 'Chunks without sources: ' + ContentChunk.where.not(
  content_source_id: ContentSource.select(:id)).count.to_s
"
```
