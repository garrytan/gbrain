# Gatekeeper

Authorization where every permission check returns both a boolean and a scope.

```ruby
policy = PostsPolicy.new(user:, newsroom:)
policy.manage.authorized?  # can they edit posts?
policy.manage.scope        # which posts can they edit?
policy.manage.authorize!   # raise if they can't
```

Works in controllers, chat tools, background jobs, tests. No framework dependency.

## Quick look

```ruby
# Controller — uses the policy() helper from Authorizable
policy(Post).manage.authorize!
@posts = policy(Post).read.scope

# Anywhere — instantiate directly
policy = PostsPolicy.new(user:, newsroom:)
policy.manage.authorized?            # => true
policy.manage.scope                  # => Post.where(newsroom: ...)

# Background job
policy = PostsPolicy.new(user: job.user, newsroom: job.newsroom)
posts = policy.read.scope.published
```

## Architecture

```
┌───────────┐  policy   ┌──────────────┐
│   Model   │──────────▶│   Registry   │
│   Post    │ registers │ Post → Posts │
└───────────┘           └──────┬───────┘
                               │ lookup
                               ▼            ┌────────────┐
                        ┌─────────────┐────▶│   Action   │
                        │   Policy    │     │ .authorized?│
                        │ PostsPolicy │     │ .scope     │
                        └─────────────┘     │ .authorize!│
                                            └────────────┘
```

Three concepts:

1. **Policy** — the foundation. Pure Ruby class. Takes `user:` and `newsroom:`,
   answers "can they?" and "what can they see?" Returns Action objects.
   Works everywhere: controllers, chat tools, jobs, tests.

2. **Registry** — maps AR models to policies. Built when models declare
   `policy PostsPolicy`. Accepts instances, classes, and relations. Strict
   lookup — missing registration is a hard error.

3. **Action** — immutable value object returned by every policy method.
   Bundles `.authorized?` (boolean), `.scope` (ActiveRecord relation),
   and `.authorize!` (raise or return self).

Policies never depend on `Current` or any framework. Controllers use the
`policy()` helper from `Authorizable` which wires in `current_user` and
`Current.newsroom`. Jobs and chat tools instantiate policies directly.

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
Each returns an `Action` with `.authorized?`, `.scope`, and `.authorize!`.
The `policy` call registers `Post → PostsPolicy` in the registry.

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

### Feature gates

Policies can check outlet features:

```ruby
class ElectionsPolicy < NewsroomPolicy
  def scope = Election.where(newsroom:)

  def enabled? = feature_enabled?(:elections)
end
```

`enabled?` defaults to `true`. `feature_enabled?` checks the newsroom's
outlet feature list. If the outlet has no feature list, everything is enabled.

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
```

The `policy` call is provided by `Gatekeeper::Model`, an ActiveRecord concern
included in `ApplicationRecord`. Only AR models can register — this is
intentional. The registry maps models to policies, not controllers or
arbitrary classes.

## The Registry

The registry resolves models, instances, and relations to policies:

```ruby
Gatekeeper.policy_for(Post)              # => PostsPolicy (class)
Gatekeeper.policy_for(Post.first)        # => PostsPolicy (instance)
Gatekeeper.policy_for(Post.where(...))   # => PostsPolicy (relation)
```

Missing registration is a hard error, not a silent nil.

## Controller integration

Controllers use the `policy()` helper from the `Authorizable` concern:

```ruby
class Admin::PostsController < Admin::BaseController
  before_action :authorize_post_create, only: [:create]
  before_action :authorize_post_update, only: [:update, :approve, :reject]
  before_action :authorize_post_destroy, only: [:destroy]

  def index
    @posts = policy(Post).read.scope.newest_first
  end

  def update
    policy(Post).manage.authorize!
    @post.update!(post_params)
  end

  private

  def posts_scope = policy(Post).read.scope

  def authorize_post_create  = policy(Post).write.authorize!
  def authorize_post_update  = policy(Post).manage.authorize!
  def authorize_post_destroy = policy(Post).admin.authorize!
end
```

`Authorizable` provides:
- `policy(model_or_record)` — resolves via registry, injects `current_user` + `Current.newsroom`
- `rescue_from Gatekeeper::NotAuthorizedError` — redirects with flash alert

### Using policies outside controllers

Jobs, chat tools, and other contexts instantiate policies directly:

```ruby
# Background job
policy = PostsPolicy.new(user: job.user, newsroom: job.newsroom)
policy.write.authorize!

# Chat tool
policy = PostsPolicy.new(user: current_user, newsroom: Current.newsroom)
if policy.write.authorized?
  post = policy.write.scope.new(title: "Draft from chat")
  post.save!
end
```

## The Action object

Every policy method returns an `Action`:

```ruby
action = policy.manage
action.authorized?  # => true (can they?)
action.scope        # => Post.where(newsroom: ...) (what can they see?)
action.authorize!   # => returns self, or raises NotAuthorizedError
```

Immutable value object. Cheap to create, safe to pass around, useful in views:

```ruby
# Controller — resolve once
@can_edit = policy(Post).manage.authorized?

# View — use N times, zero queries
<%= link_to "Edit", edit_path(post) if @can_edit %>
```

## Role hierarchy

```
owner > editor > author > contributor
```

`action(:editor)` authorizes editors, owners, and system admins. System admins
bypass role checks but still get newsroom-scoped results.

## Testing

Test helpers in `test/test_helpers/gatekeeper_test_helper.rb`:

```ruby
# Policy unit tests
test "editor can manage posts" do
  assert_authorized @editor, Post, :manage
end

test "author cannot manage posts" do
  refute_authorized @author, Post, :manage
end

# Integration tests — assert denied access
test "contributor cannot create posts" do
  sign_in_as @contributor
  switch_to_newsroom @gl
  assert_denied { post admin_posts_path, params: { post: { title: "x" } } }
end

# Direct policy instantiation (no helpers needed)
test "scope returns posts for the newsroom" do
  policy = PostsPolicy.new(user: @admin, newsroom: @gl)
  assert_equal Post.where(newsroom: @gl).to_sql, policy.scope.to_sql
end
```

Available helpers:
- `policy_as(user, model, newsroom:)` — build a policy
- `assert_authorized(user, model, level, newsroom:)` — assert permission granted
- `refute_authorized(user, model, level, newsroom:)` — assert permission denied
- `assert_denied { ... }` — assert request redirected with access denied flash
- `switch_to_newsroom(newsroom)` — switch admin newsroom context
- `create_member(newsroom, role:)` — create a user with a newsroom membership

## File layout

```
lib/
  gatekeeper.rb               # module + registry singleton + error classes
  gatekeeper/
    policy.rb                 # Gatekeeper::Policy base class
    action.rb                 # Gatekeeper::Action value object
    registry.rb               # Gatekeeper::Registry (model → policy map)
    model.rb                  # Gatekeeper::Model concern (AR registration)

app/
  policies/                   # one per domain
    newsroom_policy.rb        # common base for newsroom-scoped policies
    posts_policy.rb

  controllers/
    concerns/
      authorizable.rb         # policy() helper + error rescue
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

**No wrapper classes.** Controllers call `policy(Post).manage.authorize!` directly.
No Ability class, no method_missing, no DSL layer between the caller and the
policy. Every permission check traces directly to a policy method.

**Sane defaults, predictable overrides.** `NewsroomPolicy` defines the common
case. Override one method to change one threshold. `denied` to lock it down.

**Strict registry.** Missing registration is a hard error, not a silent nil.
A security auditor can inspect the registry and see every model-to-policy mapping.

**Scope is the primary mechanism.** The scope determines what records are visible.
`.authorized?` is derived from the same role check — if you have the role, the
scope is live; if not, `Model.none`. One source of truth.
