# Phase 4: Newsroom Features & Roles

**Status:** Plan
**Depends on:** Phase 2 (Newsroom model + outlets) — shipping in PR #552
**Last updated:** 2026-03-17

## What We're Building

A unified feature + authorization layer on `Newsroom`. Every admin capability is a "feature" — the newsroom controls whether it's available (on/off), and role logic within each feature controls what a user can do.

**User outcome:** An RA editor logs into admin, sees only RA features (posts, threads, voices), can create/edit content in their newsroom, can't see GL data, can't see GL-only features (elections, memberships, chat). A system admin still sees everything.

## Core Concepts

### Features live on the Newsroom

```
Current.newsroom.features.posts.enabled?     # is this feature on?
Current.newsroom.features.posts.create?      # can this user create?
Current.newsroom.features.elections.enabled?  # GL: true, RA: false
Current.newsroom.features.elections.disabled? # GL: false, RA: true
```

The newsroom is the domain root. It has features (capability/permission API), posts (data), and members (people).

### Two layers in one API

```
┌─────────────────────────────────────────────────────────────┐
│  Current.newsroom.features.posts.create?                    │
│                                                             │
│  Layer 1: Is the feature ON for this newsroom?              │
│           Superfeature plan class → enabled/disabled         │
│           DB FeatureFlag can override (kill switch/rollout)  │
│                                                             │
│  Layer 2: Does this user have the right ROLE?               │
│           NewsroomMembership → role hierarchy check          │
│           System admins bypass                               │
│                                                             │
│  Both must pass → true                                      │
└─────────────────────────────────────────────────────────────┘
```

### Feature = domain object

Each feature is a class in `app/features/`. It encapsulates the on/off state (from the plan) and role-based action permissions (from the membership).

```
app/features/
  base_plan.rb              # defaults — content enabled, platform disabled
  garrys_list_plan.rb       # GL overrides — enables platform features
  root_access_plan.rb       # RA — inherits base, minimal overrides
  posts_feature.rb          # role logic for posts
  stories_feature.rb        # role logic for stories
  x_threads_feature.rb      # role logic for threads
  elections_feature.rb      # simple on/off (system admin only)
  chat_feature.rb           # simple on/off (system admin only)
  memberships_feature.rb    # simple on/off (system admin only)
  ...
```

### Outlet stays pure presentation

`Current.outlet` = hostname, logo, colors, view path. Unchanged.
`Current.newsroom` = data, features, roles, content. Where the new work lives.

## Architecture

```
Request (hostname)
     │
     ▼
Current.outlet = Outlets::GarrysList     ← presentation (unchanged)
Current.newsroom = Newsroom#1            ← data + auth
     │
     ├─► Current.newsroom.features       ← plan + role checks
     │     .posts.enabled?                    feature on?
     │     .posts.create?                     user can create?
     │     .elections.disabled?               feature off for RA
     │
     ├─► Current.newsroom.posts           ← data (just Rails)
     │
     └─► Current.newsroom.members         ← people with roles
```

### Admin controller flow

```
Admin::BaseController
  before_action :require_admin_access    ← system admin OR has membership
  before_action :set_admin_newsroom      ← from session, scoped to user's newsrooms
     │
     ▼
Admin::PostsController
  def index
    raise NotAuthorizedError unless Current.newsroom.features.posts.enabled?
    @posts = Current.newsroom.posts.newest_first
  end

  def create
    raise NotAuthorizedError unless Current.newsroom.features.posts.create?
    @post = Current.newsroom.posts.new(post_params)
    ...
  end
```

### Sidebar nav

```erb
<%# Admin sidebar — driven by features %>
<% if Current.newsroom.features.posts.enabled? %>
  <%= link_to "Posts", admin_posts_path %>
<% end %>
<% if Current.newsroom.features.stories.enabled? %>
  <%= link_to "Stories", admin_stories_path %>
<% end %>
<% if Current.newsroom.features.elections.enabled? %>
  <%= link_to "Elections", admin_elections_path %>
<% end %>
```

## Data Model

### newsroom_memberships table

```ruby
create_table :newsroom_memberships do |t|
  t.references :user, null: false, foreign_key: true
  t.references :newsroom, null: false, foreign_key: true
  t.string :role, null: false
  t.timestamps
end
add_index :newsroom_memberships, [:user_id, :newsroom_id], unique: true
```

Seed: all existing admins get `owner` role in all newsrooms.

### NewsroomMembership model

```ruby
class NewsroomMembership < ApplicationRecord
  ROLES = %w[owner editor author contributor].freeze  # most → least privileged

  belongs_to :user
  belongs_to :newsroom

  validates :role, presence: true, inclusion: { in: ROLES }
  validates :user_id, uniqueness: { scope: :newsroom_id }
  validate :at_least_one_owner_remains, on: :destroy

  def role_at_least?(minimum_role)
    idx = ROLES.index(role)
    min_idx = ROLES.index(minimum_role.to_s)
    return false unless idx && min_idx
    idx <= min_idx
  end

  private

  def at_least_one_owner_remains
    if role == "owner" && newsroom.newsroom_memberships.where(role: "owner").count <= 1
      errors.add(:base, "Newsroom must have at least one owner")
    end
  end
end
```

### Associations

```ruby
# user.rb
has_many :newsroom_memberships, dependent: :destroy
has_many :newsrooms, through: :newsroom_memberships

# newsroom.rb
has_many :newsroom_memberships, dependent: :destroy
has_many :members, through: :newsroom_memberships, source: :user

def features
  @features ||= feature_plan.new(user: Current.user, newsroom: self)
end

private

def feature_plan
  "#{outlet_module}Plan".constantize
end
```

## Feature Classes

### Plan classes (Superfeature)

```ruby
# app/features/base_plan.rb
class BasePlan < Superfeature::Plan
  attr_reader :user, :newsroom

  def initialize(user:, newsroom:)
    @user = user
    @newsroom = newsroom
  end

  # Content features — enabled by default
  def posts       = PostsFeature.new(user:, newsroom:)
  def stories     = StoriesFeature.new(user:, newsroom:)
  def x_threads   = XThreadsFeature.new(user:, newsroom:)
  def digests     = DigestsFeature.new(user:, newsroom:)
  def voices      = VoicesFeature.new(user:, newsroom:)

  # Platform features — disabled by default (system admin only)
  def elections   = ElectionsFeature.new(user:, newsroom:, plan_enabled: false)
  def chat        = ChatFeature.new(user:, newsroom:, plan_enabled: false)
  def memberships = MembershipsFeature.new(user:, newsroom:, plan_enabled: false)
  def inbox       = InboxFeature.new(user:, newsroom:, plan_enabled: false)
  def ip_blocks   = IpBlocksFeature.new(user:, newsroom:, plan_enabled: false)
end

# app/features/garrys_list_plan.rb
class GarrysListPlan < BasePlan
  def elections   = ElectionsFeature.new(user:, newsroom:, plan_enabled: true)
  def chat        = ChatFeature.new(user:, newsroom:, plan_enabled: true)
  def memberships = MembershipsFeature.new(user:, newsroom:, plan_enabled: true)
  def inbox       = InboxFeature.new(user:, newsroom:, plan_enabled: true)
  def ip_blocks   = IpBlocksFeature.new(user:, newsroom:, plan_enabled: true)
end

# app/features/root_access_plan.rb
class RootAccessPlan < BasePlan
  # Inherits base — content features enabled, platform features disabled
end
```

### Content feature class (role-aware)

```ruby
# app/features/posts_feature.rb
class PostsFeature
  def initialize(user:, newsroom:, plan_enabled: true)
    @user = user
    @newsroom = newsroom
    @plan_enabled = plan_enabled
  end

  def enabled?  = @plan_enabled && (system_admin? || role_at_least?(:contributor))
  def disabled? = !enabled?
  def create?   = @plan_enabled && (system_admin? || role_at_least?(:author))
  def edit?     = @plan_enabled && (system_admin? || role_at_least?(:editor))
  def destroy?  = @plan_enabled && (system_admin? || role_at_least?(:owner))

  private

  def system_admin? = @user&.admin?

  def membership
    return @membership if defined?(@membership)
    @membership = @user&.newsroom_memberships&.find_by(newsroom: @newsroom)
  end

  def role_at_least?(minimum)
    membership&.role_at_least?(minimum) || false
  end
end
```

### Platform feature class (system admin only)

```ruby
# app/features/elections_feature.rb
class ElectionsFeature
  def initialize(user:, newsroom:, plan_enabled: true)
    @user = user
    @plan_enabled = plan_enabled
  end

  def enabled?  = @plan_enabled && @user&.admin?
  def disabled? = !enabled?

  # Platform features don't have granular actions
  # If you can see it, you can use it
  def create?  = enabled?
  def edit?    = enabled?
  def destroy? = enabled?
end
```

### DB overrides (feature flags as kill switches)

```ruby
# Code default:  BasePlan says elections = disabled for RA
# DB override:   FeatureFlag(newsroom: ra, name: "elections", enabled: true)
# Result:        elections enabled for RA (gradual rollout)

# Code default:  GarrysListPlan says chat = enabled
# DB override:   FeatureFlag(newsroom: gl, name: "chat", enabled: false)
# Result:        chat disabled for GL (kill switch during incident)
```

This layer is future work — the plan classes are sufficient to start. DB overrides can be added when needed without changing the API.

## Controller Integration

### Admin::BaseController

```ruby
class Admin::BaseController < ApplicationController
  before_action :require_admin_access
  before_action :set_admin_newsroom
  before_action :set_nav_counts
  layout "admin"

  private

  def require_admin_access
    unless current_user&.admin? || current_user&.newsroom_memberships&.exists?
      redirect_to root_path, alert: "You are not authorized to access this page."
    end
  end

  def set_admin_newsroom
    if current_user.admin?
      if session[:admin_newsroom_id].present?
        Current.newsroom = Newsroom.find_by(id: session[:admin_newsroom_id]) || Current.newsroom
      end
      @newsrooms = Newsroom.order(:name)
    else
      user_newsrooms = current_user.newsrooms.order(:name)
      if session[:admin_newsroom_id].present? && user_newsrooms.exists?(id: session[:admin_newsroom_id])
        Current.newsroom = Newsroom.find(session[:admin_newsroom_id])
      else
        Current.newsroom ||= user_newsrooms.first
      end
      @newsrooms = user_newsrooms
    end
  end

  def authorize_feature!(feature_method)
    feature = Current.newsroom.features.send(feature_method)
    raise PolicyAuthorization::NotAuthorizedError unless feature.enabled?
    feature
  end

  def deny_access
    Rails.logger.info("[Auth] Denied user #{current_user&.id} access — redirecting")
    redirect_to root_path, alert: "You are not authorized to access this page."
  end
end
```

### Content controller example

```ruby
class Admin::PostsController < Admin::BaseController
  before_action :ensure_posts_feature

  def index
    @posts = Current.newsroom.posts.newest_first
    @pagy, @posts = pagy(@posts, limit: 20)
  end

  def create
    raise PolicyAuthorization::NotAuthorizedError unless @feature.create?
    @post = Current.newsroom.posts.new(post_params)
    @post.author = current_user
    ...
  end

  def destroy
    raise PolicyAuthorization::NotAuthorizedError unless @feature.destroy?
    @post = Current.newsroom.posts.find(params[:id])
    ...
  end

  private

  def ensure_posts_feature
    @feature = authorize_feature!(:posts)
  end

  def set_post
    # Scoped to newsroom — prevents cross-newsroom IDOR
    @post = if current_user.admin?
              Post.find(params[:id])
            else
              Current.newsroom.posts.find(params[:id])
            end
  end
end
```

## Sidebar Nav

```erb
<%# app/views/layouts/admin.html.erb — nav section %>

<%# Content features %>
<% if Current.newsroom.features.posts.enabled? %>
  <%= admin_nav_link "Posts", admin_posts_path, icon: "newspaper" %>
<% end %>
<% if Current.newsroom.features.stories.enabled? %>
  <%= admin_nav_link "Stories", admin_stories_path, icon: "book-open" %>
<% end %>
<% if Current.newsroom.features.x_threads.enabled? %>
  <%= admin_nav_link "X Threads", admin_x_threads_path, icon: "message-square" %>
<% end %>
<% if Current.newsroom.features.digests.enabled? %>
  <%= admin_nav_link "Digests", admin_digests_path, icon: "mail" %>
<% end %>

<%# Platform features (system admin only when enabled) %>
<% if Current.newsroom.features.memberships.enabled? %>
  <%= admin_nav_link "Members", admin_memberships_path, icon: "users" %>
<% end %>
<% if Current.newsroom.features.elections.enabled? %>
  <%= admin_nav_link "Elections", admin_elections_path, icon: "vote" %>
<% end %>
<% if Current.newsroom.features.chat.enabled? %>
  <%= admin_nav_link "Chat", admin_chats_path, icon: "message-circle" %>
<% end %>
```

## Controller Classification

| Controller | Feature | Scoping | Who sees it |
|---|---|---|---|
| PostsController | `posts` | `Current.newsroom.posts` | contributor+ |
| StoriesController | `stories` | `Current.newsroom` scoped | author+ |
| XThreadsController | `x_threads` | `Current.newsroom` scoped | author+ |
| DigestsController | `digests` | `Current.newsroom` scoped | editor+ |
| VoicesController | `voices` | `Current.newsroom` scoped | editor+ |
| MembershipsController | `memberships` | platform-wide | system admin |
| ElectionsController | `elections` | shared data | system admin |
| ChatsController | `chat` | platform-wide | system admin |
| InboxController | `inbox` | platform-wide | system admin |
| IpBlocksController | `ip_blocks` | platform-wide | system admin |
| DashboardController | — | per-newsroom stats | all with access |
| NewsroomMembershipsController | — | NEW | owner+ per newsroom |

## Commit Plan

### Commit 1: Migration + NewsroomMembership model
- Migration: `newsroom_memberships` table + seed admins as owners
- `NewsroomMembership` model with role hierarchy, validations, last-owner guard
- Associations on `User` and `Newsroom`
- Fixtures + model tests

### Commit 2: Superfeature gem + plan classes
- Add `superfeature` to Gemfile
- `app/features/base_plan.rb`, `garrys_list_plan.rb`, `root_access_plan.rb`
- `Newsroom#features` method
- Plan tests

### Commit 3: Feature domain classes
- `app/features/posts_feature.rb` and other content features
- `app/features/elections_feature.rb` and other platform features
- Feature class tests (each role level, system admin bypass, plan disabled)

### Commit 4: Admin::BaseController integration
- `require_admin_access` replaces `require_admin`
- `set_admin_newsroom` scopes for non-admins
- `authorize_feature!` helper
- Deny access logging
- Integration tests: system admin unchanged, editor sees only their newsroom

### Commit 5: Migrate content controllers
- PostsController, StoriesController, XThreadsController, DigestsController
- `ensure_*_feature` before_action on each
- Scoped record lookups (`Current.newsroom.posts.find` for non-admins)
- Integration tests for each

### Commit 6: Sidebar nav driven by features
- Admin layout nav checks `Current.newsroom.features.*.enabled?`
- Non-admin users see only relevant nav items
- View tests

### Commit 7: Membership management UI
- `Admin::NewsroomMembershipsController` — add/remove/change roles
- Simple admin page: list members, role dropdown, add by email
- Only accessible to owners of that newsroom (or system admin)

## What This Does NOT Include

- DB-backed feature flag overrides (future — when we need kill switches)
- Invitation flow (email invite to join a newsroom)
- Per-record authorization ("can user edit THIS specific post" — only newsroom-level)
- Audit trail for role changes
- API token scoping
- Per-newsroom admin dashboard stats

## Verification

1. All existing tests pass (system admins work identically)
2. NewsroomMembership: validations, role hierarchy, last-owner guard
3. Feature classes: each role level, system admin bypass, plan enabled/disabled
4. Integration: editor user accesses admin, sees only their newsroom features/content
5. Integration: editor cannot access other newsroom's posts by ID
6. Integration: system admin still sees everything, can switch newsrooms
7. Sidebar: non-admin sees only enabled features for their newsroom
