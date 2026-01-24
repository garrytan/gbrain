# Claude Context for Garry's List

## Project Overview

Garry's List is a 501(c)(4) civic engagement platform for the Bay Area and California. The app allows users to sign up, get verified by uploading donation receipts, and access members-only content.

## Architecture

### Models
- `User` - Authentication, verification status (unverified/pending_review/verified), admin flag
- `Post` - Blog posts with ActionText content, visibility (public/members_only), status (draft/published/archived)
- `Comment` - Threaded comments on posts (verified members only)
- `DonationReceipt` - Uploaded receipts for verification, status (pending/approved/rejected)
- `TeamMember` - Team page entries with photos
- `Session` - Rails 8 authentication sessions

### RAG & Content Models
- `ContentSource` - Articles, tweets, documents with metadata and thread fields (conversation_id, parent_content_source_id, relationship_type)
- `ContentChunk` - Text chunks with OpenAI embeddings for vector search
- `ContentBundle` - Groups related content (threads, quotes) for AI consumption
- `ContentBundleItem` - Bundle membership with role (root, quoted, thread_item, linked_article)
- `XAccount` - Tracked X/Twitter accounts with organization links
- `TweetLink` - Tweet→article relationships with sentiment analysis

### Key Controllers
- `PagesController` - Homepage, team page
- `PostsController` - Blog listing and show
- `VerificationsController` - Upload donation receipts
- `CommentsController` - Post comments (Turbo Stream)
- `Admin::*` - Admin panel controllers

### Authentication
- Uses Rails 8 built-in authentication generator
- Google OAuth via `oauth2` gem (OauthController)
- Custom registration flow (RegistrationsController)

### Key Services
- `XApiService` - Twitter API v2 client (fetch_user_tweets, fetch_thread, extract_urls)
- `ThreadIngestionService` - Full context tweet ingestion (threads, quotes, URL crawling)
- `ContentBundleBuilder` - Assembles bundles from related tweets
- `ContentBundleFormatter` - Generates structured markdown for AI
- `FirecrawlService` - Web scraping via Firecrawl API
- `AffinityScoreAgent` - LLM-based content scoring (-100 to +100)

## Design System

### Colors (Muted Patriotic Theme)
- Primary: Slate (slate-700, slate-800) - muted navy blue
- Accent: Rose (rose-700, rose-800) - muted red
- Text: Gray scale (gray-500 through gray-900)

### Logo
- Located at `app/assets/images/logo.png`
- Bear logo with "Garry's List" text and stars
- Current display size: 205x116px (1/3 of source)
- Source PNG: 616x347px

### Key Tailwind Notes
- Using Tailwind CSS v4 with CSS-first configuration
- Config in `app/assets/tailwind/application.css`
- Arbitrary values like `h-[174px]` require `bin/rails tailwindcss:build`
- For logo sizing, inline styles work more reliably than Tailwind classes

### Design Preferences
- **Horizontal rules**: Keep subtle/low contrast (use fog-dark color with opacity)
- **Chat citations**: Footnote numbers should be plain text (no link colors), just subtle gray superscripts
- **Chat font sizes**: Homepage widget uses 14px, full /chat page uses 16px
- **Nav links**: All nav links should be same color (earth), no special colors for Chat or Get Verified

## Common Tasks

### Rebuild Tailwind CSS
```bash
bin/rails tailwindcss:build
```

### Crop/Edit Logo with ImageMagick
```bash
# Trim whitespace
magick logo.png -trim +repage logo.png

# Crop from left/top
magick logo.png -crop +10+10 +repage logo.png

# Check dimensions
sips -g pixelWidth -g pixelHeight logo.png
```

### Run Server
```bash
bin/rails server
```

## File Locations

- Views: `app/views/`
- Layout: `app/views/layouts/application.html.erb`
- Homepage: `app/views/pages/home.html.erb`
- Logo: `app/assets/images/logo.png`
- Tailwind config: `app/assets/tailwind/application.css`
- Routes: `config/routes.rb`

## Verification Flow

1. User signs up (unverified)
2. User uploads donation receipts at `/verification`
3. Admin reviews receipts in admin panel
4. When approved receipts total $1,000+, user becomes verified
5. Verified users can comment and access members-only posts

## Prompt Evaluation System

The chat agent's behavior is tested via prompt evals in `test/evals/`. These are real API calls that verify the agent behaves correctly.

### Running Evals

```bash
# Run all evals (costs money - real API calls)
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb

# Run specific category
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n /tool_usage/
PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n /voice_fidelity/

# Use cached responses (faster iteration)
PROMPT_EVAL=1 EVAL_CACHE=1 bin/rails test test/evals/eval_test.rb
```

### Test Categories

| Category | What It Tests |
|----------|---------------|
| `tool_usage` | Correct tool calls (save_memory, update_profile, etc.) |
| `voice_fidelity` | Sounds like Garry - direct, specific, no filler |
| `onboarding` | New vs returning user handling |
| `disagreement` | Maintains positions while staying curious |
| `group_recommendations` | Only recommends from approved sources |

### When to Run Evals

- **Before/after prompt changes** - Verify you didn't break existing behavior
- **Adding new behavior** - Write the eval first, then update the prompt
- **Debugging agent issues** - Add a case that reproduces the bug

### Adding New Eval Cases

1. Create a YAML file in `test/evals/cases/<category>/`
2. Define user state, message, and expectations
3. Run: `PROMPT_EVAL=1 bin/rails test test/evals/eval_test.rb -n test_<category>_<name>`

See `test/evals/README.md` for full documentation.

## Architecture Decisions

When making architectural decisions (database schema, service patterns, API design, etc.), always:
1. Document the decision and alternatives considered
2. Explain the rationale for the chosen approach
3. Note any tradeoffs or future considerations

This helps maintain context across sessions and ensures design choices are understood.

### Thread & Quote Context (v0.6.7)

**Separate ContentSources with Relationships** - Each tweet is stored as its own ContentSource with relationship fields (conversation_id, parent_content_source_id, relationship_type). This enables deduplication, individual embeddings, and per-source TweetLinks.

**Thread Detection** - Uses Twitter's conversation_id to group threads, filters by author_id == in_reply_to_user_id for self-replies. Max 20 tweets per thread.

**Quote Depth Limit** - Follows nested quotes up to 3 levels deep. Handles quote-of-quote-of-quote scenarios without infinite recursion.

**Bundle Context for AI** - When SearchKnowledgeTool finds a tweet with thread/quote context, it returns the full formatted bundle markdown instead of just matching chunks. AI sees complete context to understand relationships.

**Key Files:**
- `app/services/thread_ingestion_service.rb` - Full context ingestion
- `app/services/content_bundle_builder.rb` - Assembles bundles
- `app/services/content_bundle_formatter.rb` - Markdown formatting
- `app/models/content_bundle.rb` - Bundle model with `for_tweet()` finder
- `app/services/chat_tools/search_knowledge_tool.rb` - Returns bundle context
