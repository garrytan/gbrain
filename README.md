# Garry's List

A 501(c)(4) civic engagement platform for the Bay Area and California. Garry's List is a community of engaged citizens working to make California a better place to live, work, raise a family, and vote.

## Features

### Core Platform
- **User Authentication**: Email/password and Google OAuth signup/login
- **Member Verification**: Upload donation receipts ($1,000+ threshold) to become a verified member
- **Blog/CMS**: Public and members-only posts with rich text content
- **Comments**: Verified members can comment on posts
- **Admin Panel**: Manage users, posts, donation receipts, and team members

### LLM-Powered Personalized Feed (v0.7.1)
- **AI-Generated Feed**: Claude Haiku generates personalized feed items based on user's political profile
- **Personalized Explainers**: 4-6 sentence explanations that reference user's specific memories and issue positions
- **Content Matching**: Semantic search finds content matching user's interests (housing, public safety, business taxes, etc.)
- **@garrytan Integration**: Always includes Garry's recent political tweets with context
- **Smart Caching**: 1-hour per-user cache, automatically invalidated when profile/memories change
- **Load More Pagination**: Turbo Stream-powered infinite scroll

### AI Chat Assistant (v0.7)
- **Homepage Chat Widget**: Blurred chat preview with email/ZIP modal for instant onboarding
- **Passwordless Start**: Users begin chatting with just email + ZIP code
- **Gated Signup Flow**: After 2 messages, prompts for password or Google OAuth to continue
- **Personalized Voter Guide**: Claude-powered chat that helps users understand local races, candidates, and ballot measures
- **Address-Based District Lookup**: Geocodes addresses to determine SF Supervisor, State Assembly, State Senate, and Congressional districts
- **Election Results Lookup**: Historical election data with vote counts, margins, and winners
- **Knowledge Base Search**: RAG-powered search across GrowSF articles, Garry's tweets, and curated political content
- **Endorsement Guidance**: Explains Garry's List positions and reasoning

### X (Twitter) Integration (v0.6.7)
- **Multi-Account Sync**: Fetch tweets from @garrytan and aligned organizations (GrowSF, CA YIMBY, SF Blueprint, etc.)
- **Thread & Quote Context**: Captures full context when Garry quotes someone's thread
  - Fetches entire self-reply threads (up to 20 tweets)
  - Follows quote chains up to 3 levels deep
  - Extracts URLs from ALL tweets in thread/quote chain
- **Content Bundles**: Groups related tweets for AI consumption
  - Structured markdown with thread positions, metrics, and linked articles
  - AI sees complete context: "Garry's quote + Matt's 5-tweet thread + linked articles"
- **Link Crawling**: Automatically crawls URLs shared in tweets via Firecrawl
- **Sentiment Analysis**: Tracks whether tweets endorse or criticize linked content
- **Affinity Scoring**: LLM-based scoring of content alignment with Garry's List values (-100 to +100)

### Election Data (v0.6)
- **Jurisdiction Hierarchy**: Federal (US) → State (CA) → Municipal (SF)
- **Office Definitions**: Term limits, voting methods (RCV, plurality), district configurations
- **District Boundaries**: PostGIS-enabled geographic lookups for all district types
- **Historical Results**: Certified election results from SF Department of Elections (2020-2024)
- **Candidate Tracking**: People who run across multiple races with vote history

## Tech Stack

- Rails 8.1
- PostgreSQL with PostGIS and pgvector extensions
- Tailwind CSS v4
- ActionText (rich text)
- ActiveStorage (file uploads)
- Hotwire (Turbo + Stimulus)
- Anthropic Claude API (chat)
- OpenAI API (embeddings)
- neighbor gem (vector similarity search)

## Setup

```bash
# Install dependencies
bundle install

# Setup database (requires PostgreSQL with PostGIS)
bin/rails db:create db:migrate

# Import district boundaries
bin/rails districts:import_all

# Seed reference data and election results
bin/rails db:seed

# Ingest GrowSF articles for RAG (requires OpenAI API key)
bin/rails rag:ingest_growsf

# Build Tailwind CSS
bin/rails tailwindcss:build

# Start the server
bin/rails server
```

## Default Admin Account

After running seeds:
- Email: `admin@garryslist.org`
- Password: `password123`

## Environment Variables / Credentials

Add to Rails credentials (`bin/rails credentials:edit`):

```yaml
google:
  client_id: your_google_client_id
  client_secret: your_google_client_secret

anthropic:
  api_key: your_anthropic_api_key

openai:
  api_key: your_openai_api_key

firecrawl:
  api_key: your_firecrawl_api_key    # Publication crawler

cicero:
  api_key: your_cicero_api_key       # District lookup

x:
  bearer_token: your_twitter_bearer_token  # X API v2
```

## Key Routes

### Public
- `/` - Homepage
- `/posts` - Blog
- `/team` - Team page

### Members
- `/verification` - Upload donation receipts
- `/chat` - AI voter guide assistant

### Admin
- `/admin` - Admin dashboard (admin users only)

## Data Models

### Election Schema
```
Jurisdiction (US, CA, SF)
  └── Office (Mayor, Supervisor, etc.)
       └── District (D1-D11, AD17, SD11, etc.)
            └── Race (per election)
                 └── Candidacy (person + race + votes)
                      └── Person (individual candidate)
```

### RAG Schema
```
ContentSource (article, tweet, document)
  ├── ContentChunk (text chunk + embedding vector)
  ├── parent_content_source (self-ref for quotes/threads)
  └── child_content_sources (quoted/thread tweets)

ContentBundle (groups related content for AI)
  ├── root_content_source (primary tweet)
  ├── bundle_type (single, thread, quote_thread)
  ├── formatted_context (pre-rendered markdown)
  └── ContentBundleItem (membership)
       ├── content_source
       ├── position (order in bundle)
       └── role (root, quoted, thread_item, linked_article)
```

### Publication Crawler Schema (v0.6.5)
```
Publication (blog/news site configuration)
  ├── CrawlRun (tracks a sync operation)
  │    └── ArticleCrawl (tracks individual article processing)
  └── ContentSource (scraped articles)
       └── ContentChunk (embedded for RAG search)
```

## Content Ingestion Architecture

### Thread & Quote Context (v0.6.7)

When Garry quote tweets someone (e.g., Matt Mahan) whose tweet is part of a thread:

```
Garry's Quote Tweet
       │
       ├──► Parent: Matt Mahan's Tweet
       │           │
       │           ├──► Thread: Matt's self-reply chain (1-20 tweets)
       │           │         │
       │           │         └──► Links from each tweet → Firecrawl
       │           │
       │           └──► Matt's links → Firecrawl
       │
       └──► Garry's links → Firecrawl
                   │
                   ▼
            ContentBundle (formatted markdown for AI)
```

**ThreadIngestionService Flow:**
1. Process primary tweet → ContentSource
2. Process quoted tweets (recursive, max 3 levels)
3. Fetch full thread if quoted tweet has conversation_id (self-replies only)
4. Extract URLs from ALL processed tweets → Firecrawl
5. Build ContentBundle → Generate formatted markdown

**SearchKnowledgeTool Enhancement:**
- Single tweets: Return standard chunks
- Tweets with context: Return full bundle markdown

### Publication Crawler

The publication crawler uses Firecrawl API for credit-efficient content ingestion:

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│   Publication   │────▶│  Firecrawl API   │────▶│  ContentSource  │
│  (config/URLs)  │     │  (Map + Scrape)  │     │  (markdown)     │
└─────────────────┘     └──────────────────┘     └────────┬────────┘
                                                          │
                        ┌──────────────────┐              │
                        │  ContentChunk    │◀─────────────┘
                        │  (embeddings)    │
                        └────────┬─────────┘
                                 │
                        ┌────────▼─────────┐
                        │  pgvector RAG    │
                        │  (chat search)   │
                        └──────────────────┘
```

### Credit Optimization

Re-syncs only pay for new content:

| Sync Type | API Credits |
|-----------|-------------|
| First sync (500 articles) | 501 (1 map + 500 scrape) |
| Re-sync (5 new articles) | 6 (1 map + 5 scrape) |

### Default Publications

Seeded via `bin/rails publications:seed`:
- **GrowSF News** - Local political news and analysis
- **GrowSF Pulse** - Weekly summaries
- **GrowSF Research** - Policy research
- **SF Blueprint** - SF policy blog

## Rake Tasks

### Districts
```bash
bin/rails districts:import_all          # Import all district types
bin/rails districts:import_sf_supervisors  # SF Supervisor districts only
```

### Publications (v0.6.5)
```bash
bin/rails publications:seed             # Seed default publications (GrowSF, SF Blueprint)
bin/rails publications:list             # List all publications with article counts
bin/rails publications:sync[slug]       # Sync a single publication (e.g., growsf-news)
bin/rails publications:sync_all         # Sync all active publications
bin/rails publications:analyze[slug]    # Preview URL discovery without full crawl
```

### X (Twitter) Sync (v0.6.6)
```bash
bin/rails x:sync_all                    # Sync all active X accounts
bin/rails x:sync[garrytan]              # Sync specific X account
bin/rails x:list                        # List X accounts with status
bin/rails x:add[username,org_slug]      # Add new X account to track
bin/rails x:remove[username]            # Remove X account
bin/rails x:test                        # Test X API connection
bin/rails x:score_all                   # Score all unscored content
```

### Content Maintenance (v0.6.6)
```bash
bin/rails content_sources:canonicalize_urls  # Normalize URLs, merge duplicates
bin/rails content_sources:find_duplicates    # Find potential duplicate URLs
```

### RAG Content Ingestion (Legacy)
```bash
bin/rails rag:ingest_growsf             # Scrape and embed GrowSF articles (use publications:sync instead)
bin/rails rag:ingest_tweets[/path]      # Import Twitter archive
bin/rails rag:ingest_url[url,type]      # Ingest single URL
```

### Endorsements
```bash
bin/rails endorsements:add[name,race,date,status,reasoning]
```

## Chat Tools

The AI assistant has access to these tools:

| Tool | Purpose |
|------|---------|
| `set_address` | Geocode address, determine all districts |
| `lookup_candidate` | Search candidate info by name |
| `lookup_measure` | Look up ballot measure details |
| `get_endorsements` | Get GL endorsements by race/election |
| `get_my_ballot` | Personalized ballot based on location |
| `lookup_election_results` | Historical vote counts and winners |
| `search_knowledge` | RAG search across knowledge base |

## Database Requirements

PostgreSQL with extensions:
- `postgis` - Geographic queries for district lookups
- `vector` (pgvector) - Embedding similarity search

```sql
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS vector;
```

## License

Proprietary - All rights reserved.
