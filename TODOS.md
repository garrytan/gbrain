# TODOs

Tracked tasks and future work for Garry's List.

## In Progress

### Media Processing
- [x] ContentMedia model
- [x] S3 upload (garryslist-public bucket)
- [x] Image OCR (Claude Vision)
- [x] Import archive media to S3 (834 files)
- [x] Article featured images (113 downloaded)
- [x] Run OCR on all images (~675 photos)
- [x] **Support >5MB images** - Auto-resize to 1500px max before OCR via ActiveStorage variants
- [x] **Reduce aggressive OCR** - Only OCR tweet attachments + article og:image, skip article body images (mostly stock photos/headshots)
- [x] **Smart image selection via LLM** - One LLM call per article to pick which images to download/OCR (photos, infographics, charts) based on URL, alt text, and content context
- [x] **Video transcription** - Use OpenAI Whisper API (~$0.006/min), ffmpeg for >25MB files
- [ ] **YouTube transcript fetching** - Extract transcripts from YouTube links in tweets
- [ ] **PDF text extraction** - Extract text from linked PDFs
- [ ] **Google Drive support** - Fetch and extract content from Google Drive links (Docs, Sheets, Slides)

### XPost Pipeline
- [x] **Classifier: 3-state classification** - worthy/not_worthy/unclear. Unclear tweets are ingested with full context, PostWorthinessEvaluator makes final call on bundle
- [ ] **Classifier: YIMBY recognition** - Recognize YIMBY-related content as housing policy
- [ ] **X API: request all properties** - Add geo, lang, context_annotations, source, edit_history_tweet_ids, etc.
- [ ] **Archive fallback for paywalled sites** - When Firecrawl fails on paywalled sites (NYTimes, WSJ, etc.), try archive.is or archive.org/web as fallback to get article content

### RAG & Chat
- [ ] **Worthiness-aware RAG** - Use XPost worthiness classification to filter what goes into RAG and/or what SearchKnowledgeTool returns in chat. Prevent low-quality/off-topic content from polluting search results.

## Future Work

### Permalink Slugs
- [ ] **Polymorphic permalink model** - Create `Permalink` model that stores slugs pointing to various objects (Posts, etc.)
  - `slug` (unique), `permalinkable_type`, `permalinkable_id`
  - Auto-delete when parent object is deleted (`dependent: :destroy`)
  - When a Post slug changes, old slug becomes a Permalink that redirects
  - Lookup: try Post.find_by(slug:), then Permalink.find_by(slug:)&.permalinkable
  - Prevents broken links when post titles/slugs change

### Attribution Improvement
- [ ] **Recursive article crawling** - Crawl links within linked articles (e.g., GrowSF links to SF Chronicle → crawl SF Chronicle too)
  - Depth limit of 1-2 hops
  - Skip social media, PDFs initially
  - Store as additional linked_articles on the bundle
- [ ] **Two-tier attribution in prompt** - Explicitly tell LLM which sources have full content vs. just URLs
  - "FULL CONTENT: [list]" vs "URL ONLY: [list]"
  - Can cite specific facts only from full content sources
- [ ] **Post-generation claim verification** - Use Haiku to verify citations
  - Extract all `[claim](url)` pairs from generated body
  - For URLs we don't have content for, verify claim matches reality
  - Flag or strip misattributed claims
- [ ] **Admin review flags** - Show warnings in admin UI for posts citing un-crawled sources
  - List URLs referenced that we don't have content for
  - Admin can verify before publishing

### Personalized Feed (v0.8)
- [ ] Topic ontology for tweets (housing, crime, education, etc.)
- [ ] User interest matching
- [ ] Feed ranking algorithm

### Analytics & Reports
- [x] **frequent_reposts.md** - Top 30 quoted accounts with samples (Susan Reynolds, T Wolf, SF Standard lead)
- [x] **frequent_article_posts.md** - Top sources: SF Chronicle (83), SF Standard (79), SF Examiner (8)

### Cleanup
- [x] Delete orphaned S3 files in garryslist-public bucket (480 files deleted)
- [x] URL canonicalization expanded (taid, sid, ss, st_rid, mc_*, click IDs) - 28 URLs updated, 3 duplicates merged

## Completed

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
