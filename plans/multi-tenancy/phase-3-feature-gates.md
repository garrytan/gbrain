---
status: archived
branch: n/a
superseded_by: phase-4-features-and-roles.md
---

# Phase 3: Feature Gates + Newsroom Roles

**Goal:** RA only exposes its features. Newsroom-level roles enable RA to have its own editors/authors without system admin access.

**Depends on:** Phase 2 (Newsroom model exists, content is scoped)

## What Ships

1. **Feature gate concern** for controllers
2. **Newsroom roles** — editor, author, contributor scoped to a newsroom
3. **Newsroom admin panel** — scoped content management for editors/authors
4. **GL-specific features gated** — chat, elections, memberships, digests, etc. only accessible through GL

## Feature Gates

Features live on the outlet module (decided in Phase 1):

```ruby
module Outlets::GarrysList
  extend self
  def features = %w[
    posts x_threads voice chat memberships elections
    digests comments stripe applications affinity_scoring
    email_outreach voter_guide article_ideas video_gen
  ]
  def feature?(f) = features.include?(f.to_s)
end

module Outlets::RootAccess
  extend self
  def features = %w[posts x_threads voice]
  def feature?(f) = features.include?(f.to_s)
end
```

### Controller Concern

```ruby
# app/controllers/concerns/newsroom_feature_gate.rb
module NewsroomFeatureGate
  extend ActiveSupport::Concern

  private

  def require_feature!(feature)
    unless Current.outlet&.feature?(feature)
      head :not_found
    end
  end
end
```

Applied to controllers:
```ruby
class ChatController < ApplicationController
  include NewsroomFeatureGate
  before_action -> { require_feature!(:chat) }
end
```

### Feature → Controller mapping

| Feature | Controllers |
|---------|------------|
| `chat` | `ChatController`, `ChatMessagesController` |
| `memberships` | `MembershipsController`, `ApplicationsController` |
| `elections` | `ElectionsController`, `RacesController` |
| `digests` | Related admin controllers |
| `comments` | `CommentsController`, `DraftCommentsController` |
| `stripe` | `StripeWebhooksController`, `CheckoutsController` |
| `email_outreach` | `Admin::UserEmailsController`, `Admin::InboxController` |
| `voter_guide` | `VoterGuideController` |
| `video_gen` | `Admin::VideoGensController` |

## Newsroom Roles

### New Table: `newsroom_memberships`

```
newsroom_memberships:
  id: bigint PK
  user_id: bigint NOT NULL FK
  newsroom_id: bigint NOT NULL FK
  role: string NOT NULL          # "owner", "editor", "author", "contributor"
  created_at, updated_at

  unique index on [user_id, newsroom_id]
```

### Role Hierarchy

| Role | Can do |
|------|--------|
| `owner` | Everything within newsroom + manage roles |
| `editor` | Manage all content, approve posts, manage pipeline |
| `author` | Create/edit own posts, manage own voice/X account |
| `contributor` | Submit article ideas, limited pipeline access |

System admin (`user.admin?`) can do everything across all newsrooms. It's orthogonal to newsroom roles.

### Authorization

```ruby
# app/models/user.rb
def newsroom_role(newsroom)
  newsroom_memberships.find_by(newsroom: newsroom)&.role
end

def newsroom_editor?(newsroom)
  newsroom_role(newsroom).in?(%w[owner editor])
end

def newsroom_access?(newsroom)
  admin? || newsroom_memberships.exists?(newsroom: newsroom)
end
```

## Newsroom Admin Panel

New route namespace for newsroom-scoped admin:

```ruby
# config/routes.rb
scope "/newsroom" do
  # Content management scoped to Current.newsroom
  resources :posts, controller: "newsroom/posts"
  resources :x_threads, controller: "newsroom/x_threads"
  resources :voices, controller: "newsroom/writing_voices"
  # etc.
end
```

```ruby
# app/controllers/newsroom/base_controller.rb
class Newsroom::BaseController < ApplicationController
  before_action :require_newsroom_access

  private

  def require_newsroom_access
    unless current_user&.newsroom_access?(Current.newsroom)
      head :not_found
    end
  end
end
```

Initially, newsroom admin views can reuse existing admin views with newsroom scoping applied. No need to rebuild the UI — just scope the queries and gate access.

## GL-Specific Features

GL features (chat, elections, memberships, etc.) stay in `app/` exactly where they are. They don't move. The feature gate just prevents RA users from accessing them. When RA visits `/chat`, they get a 404. GL users see it as always.

If RA wants its own version of a GL feature later (e.g., RA digests with different templates), that's handled by:
1. Adding `digests` to RA's feature list
2. RA-specific views via `prepend_view_path` or outlet-specific partials
3. Service-level newsroom awareness (DigestGenerationService gets newsroom context)

That's future work, not Phase 3 scope.

## Files to Create

| File | What |
|------|------|
| `app/controllers/concerns/newsroom_feature_gate.rb` | Feature gate concern |
| `db/migrate/xxx_create_newsroom_memberships.rb` | Roles table |
| `app/models/newsroom_membership.rb` | Role model |
| `app/controllers/newsroom/base_controller.rb` | Newsroom admin base |

## Files to Modify

| File | Change |
|------|--------|
| GL-specific controllers (~15) | Add `require_feature!` before_action |
| `app/models/user.rb` | Add newsroom role methods |
| `config/routes.rb` | Add newsroom admin routes |

## Open Questions

- [ ] Should newsroom admin be at `/newsroom` or scoped under `/admin/newsroom`?
- [ ] Do newsroom roles need an invitation flow, or is it admin-assigned only?
- [ ] Should the existing `/admin` redirect to newsroom admin for non-system-admins?
