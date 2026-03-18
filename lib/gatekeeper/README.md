# Gatekeeper

Authorization where every permission check returns both a boolean and a scope.

```ruby
policy = PostsPolicy.new(user:, newsroom:)
policy.manage.authorized?  # can they edit posts?
policy.manage.scope        # Post.where(newsroom:) — which posts can they edit?
```

Works in controllers, chat tools, background jobs, tests. No framework dependency.

## Quick look

```ruby
# Anywhere — portable, explicit
policy = PostsPolicy.new(user:, newsroom:)
policy.manage.authorized?            # => true
policy.manage.scope                  # => Post.where(newsroom: ...)

# Sugar — on User
Current.user.can.edit? post          # => true
Current.user.can.read Post.all       # => Post.where(newsroom: ...)

# Controller — convention-based
class Admin::PostsController < Admin::BaseController
  policy PostsPolicy

  authorize :approve, :reject, -> { it.can.manage? @post }
end
```

## Architecture

```
┌───────────┐  policy   ┌──────────────┐
│   Model   │──────────▶│   Registry   │
│   Post    │ registers │ Post → Posts │
└───────────┘           └──────┬───────┘
                               │ lookup
┌───────────────┐              ▼            ┌────────────┐
│ User::Ability │─────▶┌─────────────┐─────▶│   Action   │
│ user.can      │      │   Policy    │      │ .authorized│
│ .edit? post   │      │ PostsPolicy │      │ .scope     │
└───────────────┘      └─────────────┘      └────────────┘
```

Four concepts:

1. **Policy** — the foundation. Pure Ruby class. Takes `user:` and `newsroom:`,
   answers "can they?" and "what can they see?" Returns Action objects.
   Works everywhere: controllers, chat tools, jobs, tests.

2. **Registry** — maps AR models to policies. Built when models declare
   `policy PostsPolicy`. Accepts instances, classes, and relations. Strict
   lookup — missing registration is a hard error.

3. **User::Ability** — sugar on User. `user.can` returns an ability that
   uses the registry to resolve models → policies. Convenience only —
   policies work fine without it.

4. **Action** — immutable value object returned by every policy method.
   Bundles `.authorized?` (boolean) and `.scope` (ActiveRecord relation).

Policies never depend on `Current` or any framework. `User::Ability` is the
only thing that touches `Current` (to resolve newsroom).

## The defaults

Most admin resources follow the same pattern:

```
read    = contributor and above
write   = author and above
manage  = editor and above
admin   = owner and above
scope   = Model.where(newsroom:)
```

These four permission levels cover every admin page. You only write code for
the exceptions.

## Defining a policy

A policy is just rules and a scope:

```ruby
# app/policies/posts_policy.rb
class PostsPolicy < NewsroomPolicy
  def scope = Post.where(newsroom:)
end
```

The model registers itself with the policy:

```ruby
# app/models/post.rb
class Post < ApplicationRecord
  policy PostsPolicy
end
```

That's it. `NewsroomPolicy` provides the four default permission levels.
Each returns an `Action` with `.authorized?` and `.scope`. The `policy`
call registers `Post → PostsPolicy` in the registry.

### Overriding a threshold

Posts require an editor to create (not just an author):

```ruby
class PostsPolicy < NewsroomPolicy
  def scope = Post.where(newsroom:)

  def write = action(:editor)
end
```

### Disabling an action

Elections are read-only in admin:

```ruby
class ElectionsPolicy < NewsroomPolicy
  def scope = Election.where(newsroom:)

  def write = denied
  def admin = denied
end
```

### Instance-level checks

Authors can only edit their own posts:

```ruby
class PostsPolicy < NewsroomPolicy
  def scope = Post.where(newsroom:)

  def edit?(post) = role_at_least?(:author) && post.author == user
end
```

### Per-action scope

Authors can only see their own drafts:

```ruby
class PostsPolicy < NewsroomPolicy
  def scope = Post.where(newsroom:)

  def drafts = action(:author, scope: scope.where(author: user))
end
```

## The policy hierarchy

```
Gatekeeper::Policy          # pure Ruby, no Rails — lives in lib/
  └─ NewsroomPolicy         # default thresholds for newsroom-scoped models
       ├─ PostsPolicy       # def scope = Post.where(newsroom:)
       ├─ StoriesPolicy     # def scope = Story.where(newsroom:)
       └─ ElectionsPolicy   # def write = denied; def admin = denied
```

Shared behavior goes on an intermediate class:

```ruby
class ContentPolicy < NewsroomPolicy
  def write = action(:editor)
end

class PostsPolicy < ContentPolicy
  def scope = Post.where(newsroom:)
end

class StoriesPolicy < ContentPolicy
  def scope = Story.where(newsroom:)
end
```

## Model registration

Models declare their policy with a one-liner:

```ruby
class Post < ApplicationRecord
  policy PostsPolicy
end

class Story < ApplicationRecord
  policy ContentPolicy
end

class Election < ApplicationRecord
  policy ElectionsPolicy
end
```

The `policy` call is provided by `Gatekeeper::Model`, an ActiveRecord concern.
Only AR models can register — this is intentional. The registry maps models to
policies, not controllers or arbitrary classes.

## The Registry

The registry resolves models, instances, and relations to policies:

```ruby
class Gatekeeper::Registry
  def initialize
    @map = {}
  end

  def register(model, policy)
    @map[model] = policy
  end

  def policy_for(model_or_record)
    klass = case model_or_record
            when Class then model_or_record
            when ActiveRecord::Relation then model_or_record.klass
            else model_or_record.class
            end
    @map.fetch(klass) { raise NoPolicyError, "No policy registered for #{klass}" }
  end
end
```

Resolution handles everything `User::Ability` might pass in:

```ruby
Gatekeeper.policy_for(Post)              # => PostsPolicy (class)
Gatekeeper.policy_for(Post.first)        # => PostsPolicy (instance)
Gatekeeper.policy_for(Post.where(...))   # => PostsPolicy (relation)
```

Missing registration is a hard error, not a silent nil.

## User::Ability

`User#can` returns a `User::Ability` — a concrete class that uses the
registry to resolve models to policies:

```ruby
Current.user.can.edit? post           # Post → registry → PostsPolicy → .manage.authorized?
Current.user.can.read Post.all        # Post → registry → PostsPolicy → .read.scope
Current.user.can.manage? post         # Post → registry → PostsPolicy → .manage.authorized?
Current.user.can.admin! post          # Post → registry → PostsPolicy → .admin, raises if denied
```

```ruby
class User::Ability
  def initialize(user:, newsroom: Current.newsroom)
    @user = user
    @newsroom = newsroom
  end

  def read?(record)  = policy(record).read.authorized?
  def read(scope)    = policy(scope).read.scope
  def write?(record) = policy(record).write.authorized?
  def edit?(record)  = policy(record).manage.authorized?
  def manage?(record) = policy(record).manage.authorized?
  def admin?(record) = policy(record).admin.authorized?
  def admin!(record)
    action = policy(record).admin
    raise Gatekeeper::NotAuthorizedError unless action.authorized?
    action
  end

  private

  def policy(model_or_record)
    Gatekeeper.policy_for(model_or_record).new(user: @user, newsroom: @newsroom)
  end
end
```

The ability is thin — every method is a one-liner that delegates to the
registry and then to the policy. The registry handles all the type resolution
(class, instance, relation). The ability just adds the `user:` and `newsroom:`
context.

### Equivalent calls

```ruby
# These do the same thing:
Current.user.can.edit? post
PostsPolicy.new(user: Current.user, newsroom: Current.newsroom).manage.authorized?
```

Use `can` in controllers and views for readability. Use policies directly in
jobs, chat tools, and tests where you have explicit context.

## Using policies directly

### In a test

```ruby
test "editor can manage but not admin" do
  NewsroomMembership.create!(user: @user, newsroom: @gl, role: "editor")

  policy = PostsPolicy.new(user: @user, newsroom: @gl)

  assert policy.manage.authorized?
  refute policy.admin.authorized?
  assert_equal Post.where(newsroom: @gl), policy.manage.scope
end
```

No controller, no request context. Instantiate, call, assert.

### In a chat tool

```ruby
policy = PostsPolicy.new(user: current_user, newsroom: Current.newsroom)

if policy.write.authorized?
  post = policy.write.scope.new(title: "Draft from chat")
  post.save!
end
```

### In a background job

```ruby
policy = PostsPolicy.new(user: job.user, newsroom: job.newsroom)
posts = policy.read.scope.published
```

## Controller integration

### Convention-based CRUD

`policy` wires RESTful actions to policy methods by convention:

```ruby
class Admin::PostsController < Admin::BaseController
  policy PostsPolicy

  def index
    @posts = policy.read.scope.newest_first
  end

  def update
    @post = policy.manage.scope.find(params[:id])
    @post.update!(post_params)
  end
end
```

The mapping:

| Controller action | Policy action | Why |
|---|---|---|
| `index`, `show`, anything not listed | `read` | Safe default |
| `new`, `create` | `write` | |
| `edit`, `update` | `manage` | |
| `destroy` | `admin` | |

`before_action` checks `.authorized?` automatically — if it fails, the user
is redirected.

### Non-RESTful actions

For one-off actions (approve, reject, archive), use `authorize` with a lambda.
It's a thin layer over `before_action` that reads better:

```ruby
class Admin::PostsController < Admin::BaseController
  policy PostsPolicy

  authorize :approve, :reject, -> { it.can.manage? @post }
  authorize :archive, -> { it.can.admin? @post }
end
```

`it` is the current user. `@post` is loaded by a prior `before_action`.

### Controller-only gates (no policy)

Some actions are just role checks with no model involved. Those don't need a
policy — they stay in the controller as plain `before_action` calls.

## Role hierarchy

```
owner > editor > author > contributor
```

`action(:editor)` authorizes editors, owners, and system admins. System admins
bypass role checks but still get newsroom-scoped results.

## The Action object

Every policy method returns an `Action`:

```ruby
action = policy.manage
action.authorized?  # => true (can they?)
action.scope        # => Post.where(newsroom: @gl) (what can they see?)
```

Immutable value object. Cheap to create, safe to pass around, useful in views:

```ruby
# Controller — resolve once
@can_edit = policy.manage.authorized?

# View — use N times, zero queries
<%= link_to "Edit", edit_path(post) if @can_edit %>
```

## Implementation

### lib/gatekeeper.rb

```ruby
module Gatekeeper
  class NotAuthorizedError < StandardError; end
  class NoPolicyError < StandardError; end

  def self.registry
    @registry ||= Registry.new
  end

  def self.register(model, policy)
    registry.register(model, policy)
  end

  def self.policy_for(model_or_record)
    registry.policy_for(model_or_record)
  end
end
```

### lib/gatekeeper/registry.rb

```ruby
class Gatekeeper::Registry
  def initialize
    @map = {}
  end

  def register(model, policy)
    @map[model] = policy
  end

  def policy_for(model_or_record)
    klass = case model_or_record
            when Class then model_or_record
            when ActiveRecord::Relation then model_or_record.klass
            else model_or_record.class
            end
    @map.fetch(klass) { raise Gatekeeper::NoPolicyError, "No policy registered for #{klass}" }
  end
end
```

### lib/gatekeeper/action.rb

```ruby
class Gatekeeper::Action
  attr_reader :scope

  def initialize(authorized:, scope:)
    @authorized = authorized
    @scope = scope
  end

  def authorized? = @authorized
end
```

### lib/gatekeeper/policy.rb

```ruby
class Gatekeeper::Policy
  ROLES = %i[contributor author editor owner].freeze

  attr_reader :user, :newsroom

  def initialize(user:, newsroom:)
    @user = user
    @newsroom = newsroom
  end

  def read   = action(:contributor)
  def write  = action(:author)
  def manage = action(:editor)
  def admin  = action(:owner)

  private

  def action(minimum_role)
    Gatekeeper::Action.new(
      authorized: role_at_least?(minimum_role),
      scope: authorized_scope(role_at_least?(minimum_role))
    )
  end

  def denied
    Gatekeeper::Action.new(authorized: false, scope: scope.none)
  end

  def scope
    raise NotImplementedError, "#{self.class} must implement #scope"
  end

  def authorized_scope(authorized)
    authorized ? scope : scope.none
  end

  def membership
    return @membership if defined?(@membership)
    @membership = user&.newsroom_memberships&.find_by(newsroom: newsroom)
  end

  def system_admin? = user&.admin? || false

  def role_at_least?(minimum_role)
    system_admin? || (membership&.role_at_least?(minimum_role) || false)
  end
end
```

### lib/gatekeeper/model.rb

```ruby
module Gatekeeper::Model
  extend ActiveSupport::Concern

  class_methods do
    def policy(klass)
      Gatekeeper.register(self, klass)
    end
  end
end
```

### app/policies/newsroom_policy.rb

```ruby
class NewsroomPolicy < Gatekeeper::Policy
  # Subclasses must implement:
  #   def scope = MyModel.where(newsroom:)
end
```

### app/models/user/ability.rb

```ruby
class User::Ability
  def initialize(user:, newsroom: Current.newsroom)
    @user = user
    @newsroom = newsroom
  end

  def read?(record)   = policy(record).read.authorized?
  def read(scope)     = policy(scope).read.scope
  def write?(record)  = policy(record).write.authorized?
  def edit?(record)   = policy(record).manage.authorized?
  def manage?(record) = policy(record).manage.authorized?
  def admin?(record)  = policy(record).admin.authorized?

  def admin!(record)
    action = policy(record).admin
    raise Gatekeeper::NotAuthorizedError unless action.authorized?
    action
  end

  private

  def policy(model_or_record)
    Gatekeeper.policy_for(model_or_record).new(user: @user, newsroom: @newsroom)
  end
end
```

## File layout

```
lib/
  gatekeeper.rb               # module + registry singleton
  gatekeeper/
    policy.rb                 # Gatekeeper::Policy base class
    action.rb                 # Gatekeeper::Action value object
    registry.rb               # Gatekeeper::Registry (model → policy map)
    model.rb                  # Gatekeeper::Model concern (AR registration)

app/
  policies/                   # one per domain
    newsroom_policy.rb        # common base for newsroom-scoped policies
    posts_policy.rb
    stories_policy.rb

  models/
    user/
      ability.rb              # User::Ability — resolves model → policy via registry

  controllers/
    concerns/
      gatekeeper_integration.rb  # policy helper + authorize + before_action wiring
```

`lib/gatekeeper/` is pure Ruby — no Rails dependency. `app/` is the Rails glue.

## Design decisions

**Actions return objects, not booleans.** `policy.write` gives you both the
permission check and the scoped query. One call, one object, both answers.

**Four permission levels, not five.** Read/write/manage/admin maps cleanly to
contributor/author/editor/owner. CRUD's five actions (index, show, create, update,
destroy) collapse into four levels because index and show are both "read."

**Models own the registration, not policies.** `Post` declares `policy PostsPolicy`,
which registers the mapping. Policies don't know or care what models use them.
Multiple models can share one policy. Only AR models can register — enforced by
the `Gatekeeper::Model` concern.

**Registry resolves any input.** Pass a class, an instance, or a relation —
the registry figures out the model class and finds the policy. Resolution logic
lives in one place, not scattered across callers.

**Plain methods, not DSLs.** `def scope = Post.where(newsroom:)` is a regular
Ruby method. Override it, test it, no magic.

**User::Ability is sugar, not the foundation.** Policies work standalone.
`User::Ability` is a concrete class that resolves models to policies via the
registry. It's the only thing that touches `Current`.

**Sane defaults, predictable overrides.** `NewsroomPolicy` defines the common
case. Override one method to change one threshold. `denied` to lock it down.

**Strict registry.** Missing registration is a hard error, not a silent nil.
A security auditor can inspect the registry and see every model-to-policy mapping.

**Convention maps controller actions to policy actions.** `update` → `manage`,
`create` → `write`. Non-RESTful actions use `authorize` with a lambda — a thin
layer over `before_action`.

**Scope is the primary mechanism.** The scope determines what records are visible.
`.authorized?` is derived from the same role check — if you have the role, the
scope is live; if not, `Model.none`. One source of truth.
