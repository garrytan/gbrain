# Twitter Archive Import - Recovery Notes

## Overview
Importing Garry's Twitter archive (~9,600 tweets) with LLM-based politics filtering.

**Started:** 2026-01-24 06:34:36 UTC
**Archive:** `/Users/garrytan/Downloads/twitter-2026-01-23-b582f54c46fd74bba044e7ff4e171b4df7cabf1f2d5cee17beaf25bf4465b817`

## API Quotas
- **Anthropic (LLM):** ~$30 for politics filtering (~9,600 calls)
- **OpenAI (Embeddings):** ~$5-10 for chunking
- **X API (Basic tier):** 15,000 posts/month - BE CAREFUL
- **Firecrawl:** ~800 URLs to crawl

## Stage Status

### Stage 1: Import with Politics Filter
- **Status:** NOT STARTED
- **Log:** `log/twitter_archive/stage1_import.log`
- **Progress:** Tracked in `log/twitter_archive/progress.json`

### Stage 2: Crawl URLs
- **Status:** NOT STARTED
- **Log:** `log/twitter_archive/stage2_crawl.log`

### Stage 3: Enrich Context (X API)
- **Status:** NOT STARTED (RUN SEPARATELY - SLOW)
- **Log:** `log/twitter_archive/stage3_enrich.log`
- **Rate limit:** 10 sec between requests (Basic tier)
- **Estimated time:** ~5 hours for ~1,900 tweets

### Stage 4: Build Bundles
- **Status:** NOT STARTED
- **Log:** `log/twitter_archive/stage4_bundles.log`

### Stage 5: Export Seeds
- **Status:** NOT STARTED
- **Output:** `db/seeds/garry_tweets/`

## Recovery Commands

If import crashes, check progress:
```bash
cat log/twitter_archive/progress.json
```

Resume from where we left off:
```bash
# The import is idempotent - just run it again
# It skips already-imported tweets (checks URL existence)
bin/rails twitter_archive:import[/path/to/archive]
```

Check what's been imported:
```bash
bin/rails twitter_archive:verify
```

Check logs:
```bash
tail -100 log/twitter_archive/stage1_import.log
```

## Database State Before Import
Run this to snapshot current state:
```bash
bin/rails runner "
puts 'Garry tweets: ' + ContentSource.where(source_type: :tweet).where(\"metadata->>'author_username' = ?\", 'garrytan').count.to_s
puts 'Bundles: ' + ContentBundle.count.to_s
"
```

## If Things Go Wrong

1. **LLM errors:** Check Anthropic dashboard, import will retry/skip
2. **Database errors:** Check `log/development.log`
3. **Rate limits:** Import will wait and retry automatically
4. **Computer restarts:** Just run the import again - it's idempotent

## Contact
This import was set up by Claude Code on 2026-01-23.
