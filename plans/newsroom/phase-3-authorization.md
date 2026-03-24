---
status: ready to deploy
branch: bradgessler/features-and-roles
---

# Phase 3: Authorization Layer

**What it is:** Role-based access control per newsroom. Authorization classes unify feature gates, role checks, and record scoping.
**Deploy risk:** Access control changes — who can do what in the admin panel. Wrong authorization = data leaks or lockouts.

## What Shipped (on branch)

### NewsroomMembership

```ruby
# app/models/newsroom_membership.rb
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
    idx <= min_idx  # lower index = higher rank
  end
end
```

Migration seeds all existing admins as owners of both newsrooms.

### BaseAuthorization

```ruby
# app/authorizations/base_authorization.rb
class BaseAuthorization
  attr_reader :user, :newsroom

  def initialize(user, newsroom)
  def enabled? = true

  private
  def system_admin? = user&.admin?
  def membership    # memoized lookup of user's membership in this newsroom
  def role_at_least?(minimum_role)  # system_admin? bypasses
  def feature_enabled?(name)        # checks newsroom.outlet.features
end
```

### PostsAuthorization (only concrete subclass so far)

```ruby
# app/authorizations/posts_authorization.rb
class PostsAuthorization < BaseAuthorization
  def enabled? = feature_enabled?(:posts)
  def index?   = role_at_least?(:contributor)
  def show?    = role_at_least?(:contributor)
  def create?  = role_at_least?(:author)
  def update?  = role_at_least?(:editor)
  def destroy? = role_at_least?(:owner)

  def scope = Post.where(newsroom: newsroom)
end
```

### Authorizable concern

```ruby
# app/controllers/concerns/authorizable.rb
module Authorizable
  def authorize(klass, action = nil)
    auth = klass.new(Current.user, Current.newsroom)
    raise NotAuthorizedError if action && !auth.public_send(action)
    auth
  end
end
```

`Admin::BaseController` includes `Authorizable`. `rescue_from NotAuthorizedError` redirects to root.

### How it works in PostsController

```ruby
def posts_scope
  authorize(PostsAuthorization).scope  # → Post.where(newsroom: newsroom)
end
```

All 5 post listing methods (pending, published, archived, drafts, generating_failed) use this scope.

## Deploy Risks

| Risk | Mitigation |
|------|------------|
| Non-admin with newsroom membership now enters admin panel | Intentional — this is the feature. They only see their newsroom's content. |
| System admin behavior changes | System admins bypass all role checks. Should be identical to before. |
| PostsAuthorization scope filters posts that were previously global | All existing posts belong to GL newsroom. GL admins see GL posts. No data loss. |
| role_at_least? with nil role or unknown role | Returns false (safe default) — guards with index checks |
| NotAuthorizedError not rescued | Rescued in Authorizable concern → redirect to root with alert |

## Decisions Made

| Decision | Rationale |
|----------|-----------|
| Plain Ruby classes, no gem/DSL | ~14 lines per authorization. No magic, no framework lock-in. |
| Authorization = feature gate + role check + scope | One class answers all three questions. No separate systems. |
| System admin bypasses role checks | Orthogonal to newsroom roles. Admins always get through. |
| Role hierarchy (owner > editor > author > contributor) | Matches RA team structure: ~30 writers with limited permissions. |
| `role_at_least?` instead of exact role match | Additive permissions — editor can do everything author can. |
| Seeded existing admins as owners | Safe default — no lockouts on deploy. |
