# TODOs

Tracked tasks and future work for Garry's List.

## In Progress

### Homepage Chat Bug
- [ ] **Data loss on 2nd user input during signup** - When a new user chats from homepage, their 2nd message gets lost during account creation modal. Need to:
  - Record the user's message before showing modal
  - Get LLM chat response in background while modal is open
  - After account creation completes, drop user back into chat with the response ready

### Media Processing
- [x] ContentMedia model
- [x] S3 upload (garryslist-public bucket)
- [x] Image OCR (Claude Vision)
- [x] Import archive media to S3 (834 files)
- [x] Article featured images (113 downloaded)
- [x] Run OCR on all images (~675 photos)
- [ ] **Video transcription** - Use OpenAI Whisper API for 45 videos + 8 GIFs
- [ ] **YouTube transcript fetching** - Extract transcripts from YouTube links in tweets
- [ ] **PDF text extraction** - Extract text from linked PDFs
- [ ] **Google Drive support** - Fetch and extract content from Google Drive links (Docs, Sheets, Slides)

## Future Work

### Personalized Feed (v0.8)
- [ ] Topic ontology for tweets (housing, crime, education, etc.)
- [ ] User interest matching
- [ ] Feed ranking algorithm

### X API Sync Improvements
- [x] **Sync parity with archive importer** - X API sync now captures tweet media, downloads article og:images, runs OCR (v0.7.3)
- [x] **Repost handling** - Reposts create ContentSource for original tweet, establish relationship, score content
- [ ] Backfill media for existing sources: `bin/rails content_sources:backfill_media`
- [ ] Test with new tweets on @garrytan account

### Analytics & Reports
- [x] **frequent_reposts.md** - Top 30 quoted accounts with samples (Susan Reynolds, T Wolf, SF Standard lead)
- [x] **frequent_article_posts.md** - Top sources: SF Chronicle (83), SF Standard (79), SF Examiner (8)

### Content Enhancements
- [ ] Article thumbnail extraction
- [ ] Content freshness scoring
- [ ] (Maybe) Parse article HTML for embedded infographics, download and OCR them

### Cleanup
- [x] Delete orphaned S3 files in garryslist-public bucket (480 files deleted)
- [x] URL canonicalization expanded (taid, sid, ss, st_rid, mc_*, click IDs) - 28 URLs updated, 3 duplicates merged

## Completed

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
