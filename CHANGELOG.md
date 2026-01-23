# Changelog

All notable changes to Garry's List will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.6.1] - 2026-01-22

### Added

#### Admin User Impersonation
- Admins can impersonate non-admin users to see the site from their perspective
- Amber header bar shows when impersonating with user details and "Stop Impersonating" link
- Impersonation blocked for admin users for security

#### Enhanced Admin User View
- AI-generated user summary (lazy-loaded via Turbo Frame)
- Full political profile display with issue positions, admired/disliked politicians
- Chat conversation viewer with expandable message history
- User memories display with type badges and confidence scores
- Summary rendered as markdown for better formatting

## [0.6.0] - 2026-01-22

### Added

#### AI Chat Assistant
- Claude-powered chat interface for personalized voter guidance
- System prompt with Garry Tan's voice and Garry's List positions
- Streaming responses with Turbo Streams
- Conversation history per user

#### Chat Tools
- `set_address` - Geocodes addresses, determines all district types (supervisor, assembly, senate, congressional)
- `lookup_candidate` - Search candidates by name with GL endorsement info
- `lookup_measure` - Look up ballot measure details and GL positions
- `get_endorsements` - List GL endorsements filtered by race/election
- `get_my_ballot` - Personalized ballot based on user's districts
- `lookup_election_results` - Historical vote counts, margins, winners
- `search_knowledge` - RAG search across knowledge base

#### Election Data Schema
- **Jurisdiction model**: Federal/state/municipal hierarchy (US → CA → SF)
- **Office model**: Elected positions with term limits, voting methods, district configuration
- **District model**: Geographic districts with PostGIS boundaries
- **Person model**: Individuals who run for office across multiple races
- **Candidacy model**: Links person to race with votes, endorsements, policy positions
- **Incumbent model**: Current officeholders with term dates
- Enhanced Race model with office/district relationships
- Enhanced Election model with jurisdiction links
- Enhanced BallotMeasure model with vote counts and measure types

#### Certified Election Results
- November 2024: Mayor, DA, Supervisors D1/3/5/7/9/11, Props A-O
- November 2022: Governor, US Senate, Supervisors D2/4/6/8/10, state/local props
- November 2020: President (SF), Supervisors D1/3/5/7/9/11, state/local props
- All results sourced from SF Department of Elections (sfelections.org)

#### RAG System
- **ContentSource model**: Tracks articles, tweets, documents with metadata
- **ContentChunk model**: Text chunks with OpenAI embeddings (text-embedding-3-small)
- **EmbeddingService**: Generates embeddings via OpenAI API
- **ContentIngestionService**: Chunks text and creates embeddings
- **GrowsfScraperService**: Scrapes growsf.org/news/ with pagination
- **TwitterArchiveImporter**: Imports political tweets from Twitter data export
- pgvector integration via neighbor gem for similarity search

#### District System
- SF Supervisor districts 1-11 with PostGIS boundaries
- CA Assembly districts (AD17, AD19)
- CA State Senate district (SD11)
- US Congressional districts (CA-11, CA-15)
- BART districts (7, 8, 9)
- DistrictLookupService for geographic queries

#### Rake Tasks
- `districts:import_all` - Import all district boundaries
- `rag:ingest_growsf` - Scrape and embed GrowSF articles
- `rag:ingest_tweets` - Import Twitter archive
- `endorsements:add` - Add GL endorsements to candidacies

### Dependencies Added
- `neighbor` gem for pgvector Rails integration
- PostgreSQL `vector` extension (pgvector)
- PostgreSQL `postgis` extension
- OpenAI API for embeddings

## [0.5.0] - 2026-01-21

### Added
- Initial chat feature with Claude AI agent
- Basic voter guide functionality
- Address geocoding with SF supervisor district lookup

## [0.4.0] - 2026-01-20

### Added
- ZIP code field to user registration
- Email capture flow improvements
- Removed password confirmation requirement
- UI updates

## [0.3.0] - 2026-01-19

### Added
- New logo (bear with stars)
- Golden Gate color palette
- Typography improvements
- Blog post enhancements

## [0.2.0] - 2026-01-18

### Added
- User authentication (email/password + Google OAuth)
- Member verification system with donation receipts
- Blog/CMS with public and members-only posts
- Comment system for verified members
- Admin panel
- Team page

## [0.1.0] - 2026-01-17

### Added
- Initial Rails 8.1 application
- PostgreSQL database
- Tailwind CSS v4 setup
- Basic homepage
