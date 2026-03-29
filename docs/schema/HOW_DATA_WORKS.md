# How Data Works in Garry's List

_Conceptual walkthrough of the data model. Read this first, then dive into domain files for table details._

## User Lifecycle

```
Signup (email or OAuth)
    │
    ▼
User created + Membership created (status: draft)
    │
    ▼
Application form (4 essays: grew_up, civic_anger_story, most_broken, influential_leader)
    │
    ▼
Membership status: applied
    │
    ├── Admin approves → status: approved
    │       │
    │       └── Stripe payment completes → status: active (User.verified? = true)
    │
    ├── Admin rejects → status: rejected
    │       └── User can re-apply → status: applied
    │
    └── Admin blocks → status: blocked (terminal, no way out)
```

**Key invariant:** There is NO `verified` boolean on User. `User#verified?` delegates to `membership&.active?`. To find verified users: `JOIN memberships WHERE status = 'active'`.

**Membership versions:** v1 = welcome email flow (admin generates email, reviews in editor). v2 = conversational onboarding (AI back-and-forth with applicant). Set at creation, immutable.

**Blocking:** `User.blocked_at` + `User.blocked_by_id` exist independently of `Membership.status = 'blocked'`. Both can be set, but they serve different purposes.

## Content Pipeline

```
X Account tracked (XAccount)
    │
    ▼
Tweets fetched (XPost) ──── Articles crawled (ContentSource)
    │                              │
    ▼                              ▼
Bundled together (ContentBundle + ContentBundleItems)
    │
    ▼
Worthiness evaluated (garrylist_worthy: true/false/nil)
    │ (nil = unevaluated, true = worthy, false = not)
    │
    ▼
Post generated (Post) via PostGenerationService
    │ (body stored in ActionText, NOT in posts table)
    │
    ├── Fact-checked (FactCheckService)
    ├── Admin reviews draft
    ├── Published (status: published)
    │
    └── X Thread designed (XThread) from post
        └── Posted to X via XThreadPostingService
```

**ContentSource types:** tweet, article, blog_post, pdf_document, youtube_video, uploaded_image, ai_generated_image, writing_sample, instagram_post, tiktok_video, threads_post.

**Crawl pipeline:** pending → crawling → crawled → processing → complete (or error with retries).

**Three-state booleans:** Both `ContentSource.garrylist_worthy` and `ContentBundle.post_worthy` use nil to mean "not yet evaluated." Don't query `WHERE garrylist_worthy = false` if you mean "not worthy" — that misses unevaluated records. Use `WHERE garrylist_worthy IS NOT TRUE` for "not worthy or unevaluated."

**Bundle merge chains:** Duplicate bundles get merged via `merged_into_id`. This forms chains (A→B→C). Always follow the chain to the canonical bundle using `canonical_bundle` method. Never assume `merged_into_id` is the final target.

## Post Generation Pipeline

```
ContentBundle (source material)
    │
    ▼
Phase 1: Research (phase_1_research)
    ├── RAG search (ContentChunks with embeddings)
    ├── Web search (Exa API)
    └── Source discovery
    │
    ▼
Phase 2: Write (phase_2_write)
    ├── Outline generation
    └── Full draft via Opus
    │
    ▼
Phase 3: Source Audit + Fact Check
    ├── Link validation
    └── Claim extraction + evidence search
    │
    ▼
generation_status: generated
    │
    ▼
Admin review → edited → published
```

**Post body:** Stored via ActionText (`has_rich_text :body`). The body is NOT in the `posts` table. To query body text: `JOIN action_text_rich_texts ON record_type = 'Post' AND record_id = posts.id`.

**Denormalized analytics:** `view_count`, `view_count_7d`, `median_time_on_page` are manually synced from `ArticleView`. They may be stale. Check `view_count_synced_at` for freshness.

## Election Data

```
Election (e.g., "2024 General Election")
    │
    ├── Race (e.g., "SF Mayor", "CA Assembly District 17")
    │       │
    │       ├── Candidate (links Person to Race via Candidacy)
    │       └── Endorsement
    │
    └── BallotMeasure (e.g., "Prop 36")

Person ←── Candidacy ──→ Race
  │
  └── Multiple candidacies across elections
```

**Ballot matching:** Users have `ocd_ids` (Open Civic Data division IDs). Races have `ocd_id`. Match via OCD ID first, fall back to legacy `district_type` + `district_number`.

**Multi-source enrichment:** Race, Person, BallotMeasure use `MultiSourceEnrichable` concern with `data_sources` JSONB tracking provenance: `{"vote_smart": {"enriched_at": "...", "ballotpedia_url": "..."}}`. Backfill only fills blank fields, never overwrites.

## Email & Engagement

```
DigestRun (batch of digest emails)
    │
    ├── UserEmail (one per recipient)
    │       status: pending → generating → generated → approved → sending → sent
    │       │
    │       └── EmailEvent (Resend webhooks: delivered, opened, clicked, bounced)
    │
    └── ShortLink (gli.st URL shortener)
            └── LinkClick (click tracking)

EventEmailRun (batch of event emails)
    │
    └── UserEmail (email_type in EVENT_EMAIL_TYPES)
```

**email_type determines required associations:**
- `"digest"` → `digest_run_id` required
- `EVENT_EMAIL_TYPES` → `event_email_run_id` required
- This is enforced by conditional validations on UserEmail

**Bounce detection:** `EmailEvent.bounced?(email)` checks for bounce events.

## Chat & AI

```
ChatConversation (mode: member or admin)
    │
    ├── ChatMessage (role: user, assistant, system, tool_call, tool_result)
    │
    └── UserMemory (facts learned about the user)
            │
            └── Linked to Channel via channel_id
                (issue, politician, personal, behavior, etc.)
```

**UserPoliticalProfile:** Stores `issue_positions` as JSONB Array of `{issue, stance, confidence, reasoning}`. `expertise_level` (novice/engaged/operator) drives digest tone.

## Key Cross-Model Patterns

### Non-Standard Foreign Keys
Many models use domain-specific FK names instead of `model_id`:
- `posts.author_id` → User
- `posts.approved_by_id` → User
- `memberships.approved_by_id` → User
- `content_sources.writer_id` → User
- `x_threads.created_by_id` → User
- `x_threads.posted_by_id` → User
- `users.blocked_by_id` → User (self-ref)
- `users.merged_into_id` → User (self-ref)
- `content_bundles.merged_into_id` → ContentBundle (self-ref)
- `content_bundles.promoted_by_id` → ContentBundle (self-ref)
- `content_sources.parent_content_source_id` → ContentSource (self-ref)

### JSONB Columns
88 JSONB columns across the schema. Most common patterns:
- **Snapshot data:** `user_context`, `post_data` on UserEmail — frozen at generation time
- **Configuration:** `metadata` on many models — extensible key-value store
- **Arrays:** `tweets` on XThread, `civic_issues_selected` on Membership
- **Dual format:** `extracted_profile_data` on Membership has legacy (flat) and new (rich) formats

### Three-State Booleans
Columns where `nil` has semantic meaning distinct from `false`:
- `ContentSource.garrylist_worthy`: nil=unevaluated, true=worthy, false=not
- `ContentBundle.post_worthy`: same pattern
- Query carefully: `WHERE worthy = false` misses unevaluated records

### Denormalized Fields
Fields synced from other tables, may be stale:
- `Post.view_count` / `view_count_7d` / `median_time_on_page` — from ArticleView
- `ContentSource.word_count` — set during crawl, not recalculated
- `ArticleAnalysis.writer_id` — denormalized from ContentSource

### ActionText / ActiveStorage
Data stored outside the model's table:
- `Post.body` → `action_text_rich_texts` (JOIN on `record_type = 'Post'`)
- `User.avatar` → `active_storage_attachments` + `active_storage_blobs`
