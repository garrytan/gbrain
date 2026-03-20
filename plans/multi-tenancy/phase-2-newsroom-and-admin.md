---
status: ready to deploy
branch: bradgessler/features-and-roles
---

# Phase 2: Newsroom Data Model + Admin Panel

**What it is:** Posts belong to a newsroom. Admin panel has a newsroom switcher. Admin session state extracted into a testable class.
**Deploy risk:** Migration on posts table (newsroom_id FK + backfill), admin access gate changes, session state.

## What Shipped (on branch)

### Newsroom model

```ruby
# app/models/newsroom.rb
class Newsroom < ApplicationRecord
  has_many :newsroom_memberships, dependent: :destroy
  has_many :members, through: :newsroom_memberships, source: :user
  has_many :posts

  validates :name, presence: true
  validates :slug, presence: true, uniqueness: true
  validates :outlet_module, presence: true, uniqueness: true

  def outlet = Outlets::Hosted.for_outlet(outlet_module)
  def theme  = Newsroom::Theme.new(outlet)
end
```

Column is `outlet_module` (not `outlet` as originally planned). Maps to `Outlets::GarrysList.outlet_key`.

### Migrations

1. `create_newsrooms` — table + seed (GL + RA created in migration, not seeds.rb)
2. `add_newsroom_id_to_posts` — nullable → backfill all to GL → NOT NULL + index

### Post scoping

- `Post belongs_to :newsroom`
- Admin post views scoped by `PostsAuthorization.scope` → `Post.where(newsroom:)`
- Public homepage scoped by `Current.newsroom`
- New posts default to `Current.newsroom` on creation

### AdminSession (uncommitted, in working tree)

```ruby
# app/models/admin_session.rb
# Owns session/cookie layer for admin newsroom selection.
# Does NOT write to Current — controller decides that.
class AdminSession
  def initialize(user:, session:)
  def access?           # system_admin? OR has any newsroom_membership
  def system_admin?     # user.admin?
  def newsroom          # resolve from session, validate, fallback to first
  def newsrooms         # system admins see all, others see their memberships
  def switch_newsroom(newsroom)  # validate + persist to session
end
```

### Admin::BaseController

```ruby
before_action :build_admin_session    # AdminSession.new(user:, session:)
before_action :require_admin_access   # @admin_session.access? or redirect
before_action :set_admin_newsroom     # Current.newsroom = @admin_session.newsroom
before_action :set_nav_counts         # cached nav badge counts
```

Replaces the old `require_admin` + inline session logic.

### Admin newsroom switcher

Dropdown in admin sidebar. System admins see all newsrooms. Non-admins see only their memberships.
Persisted via `session[:admin_newsroom_id]`. Validated on every request by AdminSession.

### Newsroom::Theme

Wraps outlet colors into CSS custom properties for admin panel theming.
Admin sidebar, content area, borders all use `--admin-*` CSS variables set from the theme.

### Feature gating in sidebar

`newsroom_feature?` helper checks `Current.newsroom.outlet.features`:
- Inbox, Memberships gated behind `:memberships` feature
- Batch Emails gated behind `:digests` feature
- Works fine as-is, no need to replace with authorization checks yet

## Deploy Risks

| Risk | Mitigation |
|------|------------|
| Posts migration on large table | Check row count first. Currently single UPDATE — batch if >100K |
| `require_admin_access` changes who can access admin | AdminSession.access? = system_admin OR has any newsroom_membership. Broader than old `require_admin` (admin-only). Existing admins unaffected. New: newsroom members get access. |
| Session key `admin_newsroom_id` doesn't exist yet | AdminSession handles missing key gracefully (falls back to first newsroom) |
| Newsroom not found for outlet | `find_by!` raises — both newsrooms must be seeded in migration |
| AdminSession nil user | All methods guard with `user&.` — returns false/empty |

## Decisions Made

| Decision | Rationale |
|----------|-----------|
| `outlet_module` column (not `outlet`) | Clearer name, maps directly to `Outlets::GarrysList.outlet_key` |
| `find_by!` (strict) | Better to fail loud than silently nil |
| Seed newsrooms in migration, not seeds.rb | Code depends on these records. Migration guarantees they exist. |
| AdminSession extracted as plain class | Testable without controllers. Reusable in chat tools, background jobs. |
| AdminSession does NOT write to Current | Separation of concerns — session state vs thread-local authority |
| `newsroom_feature?` stays as-is | Works, simple, no reason to abstract further yet |
