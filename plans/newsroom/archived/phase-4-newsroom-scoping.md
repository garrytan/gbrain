---
status: planned
branch: TBD (one branch per page)
depends_on: bradgessler/features-and-roles
---

# Phase 4: Newsroom Scoping — Page-by-Page Conversion

**Status:** Planned
**Depends on:** Phase 4 (authorization layer) — in progress
**Last updated:** 2026-03-17

## What We're Building

Every admin page that manages content gets scoped to `Current.newsroom`.
Every admin page that shows people gets filtered by newsroom membership.
One PR per page. Each PR ships independently behind the existing newsroom switcher.

```
┌────────────────────────────────────────────────────────────┐
│                    ADMIN PANEL SCOPING                      │
├────────────────────────────┬───────────────────────────────┤
│  HARD-SCOPED               │  SOFT-FILTERED                │
│  (newsroom_id FK)          │  (join through memberships)   │
│                            │                               │
│  Posts ✅ (Phase 2)        │  Users                        │
│  Stories                   │  Memberships                  │
│  Channels                  │  Comments                     │
│  X Threads                 │  Inbox / Responses            │
│  Content Sources           │  Chats                        │
│  Content Bundles           │                               │
│  X Posts                   │                               │
│  Digests                   │                               │
│  Video Gens                │                               │
└────────────────────────────┴───────────────────────────────┘
```

**Hard-scoped:** Model gets `newsroom_id` FK. Authorization scope = `Model.where(newsroom:)`.
Non-system-admins only see records in their newsroom. System admins see current newsroom's records (switch via dropdown).

**Soft-filtered:** No FK change. Authorization scope joins through `newsroom_memberships`.
Non-system-admins only see users/content connected to their newsroom. Hard gate — no global browsing.

## Decisions Made

| Decision | Choice | Rationale |
|----------|--------|-----------|
| FK model for content | Direct FK (`newsroom_id` on each table) | Simple, fast queries, clear ownership. A Story belongs to exactly one newsroom. |
| People access model | Hard gate | Non-system-admins ONLY see users in their newsroom. No global search. System admins see all + filter. |
| Shared model concern | `NewsroomScoped` | Standardize `belongs_to :newsroom` + validations across models. |
| Auth class defaults | BaseAuthorization gets defaults | index?/show? = contributor, create? = author, update? = editor, destroy? = owner. Subclasses override only what differs. |
| Nav counts | Fix incrementally | Each PR updates its nav count to be newsroom-scoped. Cache key becomes `"admin/nav_counts/#{Current.newsroom&.id}"`. |
| Ship model | One page per PR | Each controller conversion is its own branch + PR. Easy to review, revert, bisect. |
| Test fixtures | Per-PR as needed | Each PR adds fixture data it needs for cross-newsroom isolation tests. |

## Phase 0: Foundation (1 PR)

| File | Change |
|------|--------|
| `app/models/concerns/newsroom_scoped.rb` | **NEW** — shared concern (`belongs_to :newsroom`) |
| `app/authorizations/base_authorization.rb` | Add default action methods (index?/show?/create?/update?/destroy?) |
| `app/controllers/admin/base_controller.rb` | Nav counts cache key → `"admin/nav_counts/#{Current.newsroom&.id}"` |
| `test/authorizations/base_authorization_test.rb` | **NEW** — test defaults |

## Phase 1: Hard-Scoped Content (1 PR each)

Ordered by dependency. Each PR follows the same template.

| # | Resource | Migration | Authorization | Notes |
|---|----------|-----------|---------------|-------|
| 1.1 | Stories | `add newsroom_id to stories` | `StoriesAuthorization` | High-value, direct post relationship |
| 1.2 | Channels | `add newsroom_id to channels` | `ChannelsAuthorization` | Organizes posts, used in nav counts |
| 1.3 | X Threads | `add newsroom_id to x_threads` | `XThreadsAuthorization` | Generated from posts |
| 1.4 | Content Sources | `add newsroom_id to content_sources` | `ContentSourcesAuthorization` | Content pipeline input |
| 1.5 | Content Bundles | `add newsroom_id to content_bundles` | `ContentBundlesAuthorization` | Content pipeline grouping |
| 1.6 | X Posts | `add newsroom_id to x_posts` | `XPostsAuthorization` | Raw ingested content |
| 1.7 | Digests | `add newsroom_id to digest_runs` | `DigestsAuthorization` | Email runs scoped to newsroom |
| 1.8 | Video Gens | `add newsroom_id to video_gens` | `VideoGensAuthorization` | Generated from posts/x_posts |

### Per-PR Template

```
1. MIGRATION
   add_column :table, :newsroom_id, :bigint
   add_index :table, :newsroom_id
   add_foreign_key :table, :newsrooms
   # Backfill all existing rows to GL newsroom
   # Then: change_column_null :table, :newsroom_id, false
   # ⚠️  Check deploy checklist for row count + migration strategy

2. MODEL
   class Story < ApplicationRecord
     include NewsroomScoped
     # ... existing code ...
   end

3. AUTHORIZATION
   class StoriesAuthorization < BaseAuthorization
     def enabled? = feature_enabled?(:stories)
     def scope = Story.where(newsroom:)
   end

4. CONTROLLER
   # Replace Model.all / Model.draft / etc. with:
   def stories_scope
     authorize(StoriesAuthorization).scope
   end

5. TESTS (ALL MANDATORY — security is top priority)
   ├─ Authorization unit test (role checks, scope)
   ├─ Cross-newsroom isolation (editor in A can't see B's records)
   ├─ No-membership user → denied from admin
   ├─ Role escalation → denied (contributor can't create)
   ├─ Nil/missing newsroom → no exception (no 500s in prod)
   └─ Existing integration tests pass unchanged
```

## Phase 2: Soft-Filtered People (1 PR each)

| # | Resource | Migration | Authorization | Notes |
|---|----------|-----------|---------------|-------|
| 2.1 | Users | None | `UsersAuthorization` | Filter by newsroom membership |
| 2.2 | Memberships | None | `MembershipsAuthorization` | Filter by newsroom membership |
| 2.3 | Comments | None | `CommentsAuthorization` | Filter by `post.newsroom_id` |
| 2.4 | Inbox/Responses | None | `InboxAuthorization` | Filter by user's newsroom membership |
| 2.5 | Chats | None | `ChatsAuthorization` | Filter by user's newsroom membership |

### Per-PR Template (People)

```
1. AUTHORIZATION
   class UsersAuthorization < BaseAuthorization
     def scope
       if system_admin?
         User.all
       else
         User.joins(:newsroom_memberships)
             .where(newsroom_memberships: { newsroom: newsroom })
       end
     end
   end

2. CONTROLLER
   def users_scope
     authorize(UsersAuthorization).scope
   end

3. TESTS (ALL MANDATORY)
   ├─ System admin sees all users
   ├─ Editor sees only users in their newsroom
   ├─ Editor can't view user profile outside their newsroom
   ├─ No-membership user → denied from admin
   └─ Existing integration tests pass unchanged
```

## User Model: Multi-Newsroom Membership

Users can belong to multiple newsrooms (like GitHub orgs). Already supported:

```
┌─────────────────────────────────────────────────────┐
│                    User (global)                     │
│  ├── NewsroomMembership(newsroom: GL, role: editor)  │
│  ├── NewsroomMembership(newsroom: RA, role: author)  │
│  └── switches between them via AdminSession          │
└─────────────────────────────────────────────────────┘
```

When switching newsrooms, the user's role changes too — editor in GL, author in RA.
`BaseAuthorization` resolves the correct membership per newsroom automatically.

## Failure Modes

| Codepath | Failure | Mitigation |
|----------|---------|------------|
| Migration backfill on large table | Lock timeout / downtime | Check row count in deploy checklist, batch if >100K |
| Auth scope with nil newsroom | NoMethodError → 500 | Mandatory nil-newsroom test per PR |
| Editor switches newsroom mid-request | Stale Current.newsroom | AdminSession re-resolves on each request |
| Nav counts cache with old key format | Wrong counts briefly | Cache expires in 5min, self-heals |

## What This Does NOT Include

- Full multi-tenant (Elections, Events, Odo, News Bias, etc.) — system-only resources
- Feature flag admin scoping — system-only
- Ops tooling (Stuck Jobs, API Costs, Cron) — system-only
- Public-facing controller changes
- Login/logout/cookie changes
- Invitation flow (email invite to join newsroom)
- Per-record authorization ("can user edit THIS specific post")
