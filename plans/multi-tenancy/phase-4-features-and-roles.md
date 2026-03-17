---
status: in_progress
branch: bradgessler/features-and-roles
depends_on: bradgessler/outlets
---

# Phase 4: Authorization Layer

**Status:** In progress
**Depends on:** Phase 2 (Newsroom model + outlets) — shipped
**Last updated:** 2026-03-17

## What We're Building

A unified authorization layer where each admin capability is a plain Ruby class that answers three questions:
1. **Feature gate:** Is this capability on for this newsroom? (`enabled?`)
2. **Role check:** Can this user perform this action? (`create?`, `update?`, `destroy?`)
3. **Scoping:** Which records come back? (`scope`)

No gem. No DSL. ~14 lines per authorization class.

**User outcome:** An RA editor logs into admin, sees only RA features (posts, threads, voices), can create/edit content in their newsroom, can't see GL data, can't see GL-only features (elections, memberships, chat). A system admin still sees everything.

## Core Concepts

### Authorization = the spine

Authorization is not a bolt-on. It's the unifying concept for multi-tenancy:

```
                 ┌─────────────────────────────┐
                 │   PostsAuthorization         │
                 │                              │
                 │   enabled?  → feature gate   │
                 │   create?   → role check     │
                 │   scope     → record filter  │
                 └─────────────────────────────┘
```

Each authorization class inherits from `BaseAuthorization` and takes `(user, newsroom)`. System admins bypass role checks. Feature gates check the outlet's feature list.

### What's built (committed)

```
app/authorizations/
  base_authorization.rb       # role_at_least?, feature_enabled?, system_admin?
  posts_authorization.rb      # first concrete authorization (~14 LOC)

app/controllers/concerns/
  authorizable.rb             # authorize(Klass, :action?) concern for controllers

app/models/
  newsroom_membership.rb      # enum role, HIERARCHY, role_at_least?
```

### How it works in a controller

```ruby
# app/controllers/admin/posts_controller.rb
class Admin::PostsController < Admin::BaseController
  def index
    auth = authorize(PostsAuthorization)     # builds from Current.user + Current.newsroom
    @posts = auth.scope.order(created_at: :desc)
  end

  def create
    authorize(PostsAuthorization, :create?)  # raises NotAuthorizedError if denied
    @post = Post.new(post_params)
    ...
  end
end
```

### Authorization class anatomy

```ruby
class PostsAuthorization < BaseAuthorization
  def enabled? = feature_enabled?(:posts)     # checks outlet.features array
  def index?   = role_at_least?(:contributor)  # system admin bypasses
  def show?    = role_at_least?(:contributor)
  def create?  = role_at_least?(:author)
  def update?  = role_at_least?(:editor)
  def destroy? = role_at_least?(:owner)

  def scope
    Post.where(newsroom: newsroom)
  end
end
```

### Sidebar nav (current stopgap)

```erb
<% if newsroom_feature?(:memberships) %>
  <%= admin_nav_link "Inbox", ... %>
  <%= admin_nav_link "Members", ... %>
<% end %>
```

`newsroom_feature?` is a helper that checks `Current.newsroom.outlet.features`. This works but should eventually be replaced by authorization objects for consistency.

## Data Model

### NewsroomMembership (built)

```ruby
class NewsroomMembership < ApplicationRecord
  HIERARCHY = %w[owner editor author contributor].freeze

  belongs_to :user
  belongs_to :newsroom

  enum :role, HIERARCHY.index_by(&:itself)  # Rails enum on string column
  validates :role, presence: true
  validates :user_id, uniqueness: { scope: :newsroom_id }
  before_destroy :ensure_at_least_one_owner_remains

  def role_at_least?(minimum_role)
    idx = HIERARCHY.index(role)
    min_idx = HIERARCHY.index(minimum_role.to_s)
    return false unless idx && min_idx
    idx <= min_idx
  end
end
```

### Role hierarchy

| Role | Posts | Stories | Threads | Voices | Manage roles |
|------|-------|---------|---------|--------|-------------|
| owner | CRUD | CRUD | CRUD | CRUD | Yes |
| editor | CRU | CRU | CRU | CRU | No |
| author | CR | CR | CR | CR | No |
| contributor | R | R | R | R | No |

System admin (`user.admin?`) bypasses all role checks.

### Resource ownership model

Most resources are **user-owned**, not newsroom-owned:
- X accounts → belong to users
- Writing voices → belong to users
- Newsrooms **subscribe** to user resources via join tables

Only `posts` has `newsroom_id` as a direct FK. Authorization for user-owned resources checks user membership, not a newsroom FK on the resource.

## Controller Classification

| Controller | Authorization class | Scoping | Who sees it |
|---|---|---|---|
| PostsController | `PostsAuthorization` | `Post.where(newsroom:)` | contributor+ |
| StoriesController | `StoriesAuthorization` | TBD | author+ |
| XThreadsController | `XThreadsAuthorization` | TBD | author+ |
| DigestsController | `DigestsAuthorization` | newsroom-scoped | editor+ |
| VoicesController | `VoicesAuthorization` | user-owned, newsroom-subscribed | editor+ |
| MembershipsController | `MembershipsAuthorization` | GL-only feature | system admin |
| ElectionsController | `ElectionsAuthorization` | GL-only feature | system admin |
| ChatsController | `ChatsAuthorization` | GL-only feature | system admin |
| InboxController | `InboxAuthorization` | GL-only feature | system admin |
| DashboardController | — | per-newsroom stats | all with access |
| NewsroomMembershipsController | — | NEW | owner+ per newsroom |

## What's Done

### Commit: NewsroomMembership model with role hierarchy
- Migration: `newsroom_memberships` table with seed (admins → owners)
- Model with Rails enum, role hierarchy, last-owner guard
- Associations on User and Newsroom
- Fixtures + 10 model tests

### Commit: Authorization layer (BaseAuthorization + PostsAuthorization + Authorizable)
- `app/authorizations/base_authorization.rb` — role checking, feature checking, system admin bypass
- `app/authorizations/posts_authorization.rb` — first concrete authorization
- `app/controllers/concerns/authorizable.rb` — `authorize(Klass, :action?)` for controllers
- `Admin::BaseController` includes `Authorizable`
- PostsController uses `authorize(PostsAuthorization).scope` for all 5 post listing methods
- Sidebar gated via `newsroom_feature?` helper
- 11 authorization tests (role hierarchy, system admin, no membership, nil user, scope)

## What Remains

### Commit A: Admin::BaseController access gate
- Replace `before_action :require_admin` with `require_admin_access`
- System admin OR has any newsroom membership → access granted
- `set_admin_newsroom` scopes newsroom list for non-admins
- Non-admin users only see/switch to their newsrooms

### Commit B: Wire remaining content controllers
- `StoriesAuthorization`, `XThreadsAuthorization`, `DigestsAuthorization`, `VoicesAuthorization`
- Each controller gets `authorize(XxxAuthorization)` calls
- Integration tests for each

### Commit C: GL-only platform authorizations
- `MembershipsAuthorization`, `ElectionsAuthorization`, `ChatsAuthorization`, `InboxAuthorization`
- These return `enabled? = false` for RA (feature not in outlet list)
- Replace `newsroom_feature?` sidebar helpers with authorization checks

### Commit D: Sidebar nav driven by authorization
- Admin layout nav checks authorization `enabled?` instead of `newsroom_feature?`
- Non-admin users see only relevant nav items
- Remove `newsroom_feature?` stopgap helper

### Commit E: Membership management UI
- `Admin::NewsroomMembershipsController` — add/remove/change roles
- Simple admin page: list members, role dropdown, add by email
- Only accessible to owners of that newsroom (or system admin)

## What This Does NOT Include

- DB-backed feature flag overrides (future — when we need kill switches)
- Invitation flow (email invite to join a newsroom)
- Per-record authorization ("can user edit THIS specific post" — only newsroom-level)
- Audit trail for role changes
- API token scoping
- User-owned resource subscription management (X accounts, voices → newsrooms)

## Verification

1. All existing tests pass (system admins work identically)
2. NewsroomMembership: validations, role hierarchy, last-owner guard ✅
3. Authorization classes: each role level, system admin bypass, feature gates ✅ (posts done)
4. Integration: editor user accesses admin, sees only their newsroom features/content
5. Integration: editor cannot access other newsroom's posts by ID
6. Integration: system admin still sees everything, can switch newsrooms
7. Sidebar: non-admin sees only enabled features for their newsroom
