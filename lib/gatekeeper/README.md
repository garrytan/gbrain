# Gatekeeper v2

Role-based authorization. One policy, declarative controller gates, full introspection.

```ruby
# Controller — declare who can access what
class Admin::PostsController < Admin::BaseController
  authorize :admin
  authorize :editor, except: [:destroy]
  authorize :author, only: [:index, :show, :create]

  def index
    @posts = if policy.editor?
      Post.where(newsroom: Current.newsroom)
    else
      Post.where(newsroom: Current.newsroom, author: current_user)
    end
  end
end

# Policy — just tells you the role
policy = NewsroomPolicy.new(user: current_user, newsroom: Current.newsroom)
policy.role          # => :editor
policy.editor?       # => true (cascading: admin is also an editor)
policy.authorized?(:editor, :admin)  # => true (strict match)
```

## Architecture

```
┌───────────────────────────────────────────────────────┐
│                    Gatekeeper v2                       │
│                                                       │
│  NewsroomPolicy        "what role does this user      │
│    .role               have in this newsroom?"        │
│    .admin? .editor? .author?                          │
│    .super_admin?                                      │
│    .authorized?(:editor, :admin)                      │
│                                                       │
│  authorize :editor     class method on controllers    │
│                        1. registers in Registry       │
│                        2. installs before_action      │
│                                                       │
│  Registry              enumerable, queryable          │
│    .for(:editor)       "what can editors do?"         │
│    .controllers        "what controllers are gated?"  │
│    .for_source(ctrl)   "what roles does this need?"   │
│                                                       │
│  Permission            value object in registry       │
│    .roles .source .actions .file .line                │
└───────────────────────────────────────────────────────┘
```

Three concepts:

1. **NewsroomPolicy** — single policy. Looks up the user's role from their
   `NewsroomMembership` and provides boolean helpers. Pure Ruby, no Rails dependency.

2. **Authorizable** — controller concern. `authorize :editor` registers the
   permission in the Registry and installs a `before_action` that enforces it.
   Also provides the `policy` helper (no arguments).

3. **Registry** — enumerable collection of `Permission` value objects. Query by
   role, source, or type. Used for auditing and introspection.

## Roles

```
admin > editor > author
```

| | Author | Editor | Admin | Super Admin |
|---|---|---|---|---|
| Read all posts | own only | yes | yes | all newsrooms |
| Create posts | yes | yes | yes | yes |
| Update posts | own only | yes | yes | yes |
| Delete posts | no | no | yes | yes |
| Manage memberships | no | no | yes | yes |

**Super admin** = `user.admin?` flag. Bypasses all role checks.

**Cascading checks** — `admin?` implies `editor?` implies `author?`. Use these
for controller logic like `if policy.editor?`.

**Strict matching** — `authorized?(:editor)` only matches the `:editor` role
(plus super_admin bypass). Used by the `authorize` before_action.

## The `authorize` class method

```ruby
class Admin::PostsController < Admin::BaseController
  authorize :admin                          # admins can do everything
  authorize :editor, except: [:destroy]     # editors can do all except destroy
  authorize :author, only: [:index, :show]  # authors can view
end
```

Multiple `authorize` calls are **additive** (OR). For a given action, the user
passes if they match ANY applicable declaration.

Options:
- `only:` — restrict to specific actions
- `except:` — exclude specific actions

## Scoping

Scoping is the controller's job, not the policy's:

```ruby
def posts_scope
  if policy.editor?
    Post.where(newsroom: Current.newsroom)
  else
    Post.where(newsroom: Current.newsroom, author: current_user)
  end
end
```

## Feature gates

Feature gates live in controllers, not policies:

```ruby
class Admin::ElectionsController < Admin::BaseController
  authorize :editor, :admin
  before_action { require_feature!(:elections) }
end
```

`require_feature!` is provided by `Authorizable`.

## Using the policy outside controllers

```ruby
policy = NewsroomPolicy.new(user: job.user, newsroom: job.newsroom)
policy.editor?       # => true
policy.role          # => :editor
policy.authorized?(:editor)  # => true
```

## Registry introspection

```ruby
# What can editors do?
Gatekeeper.permissions_for(:editor).each do |p|
  puts "#{p.source} #{p.actions} #{p.file}:#{p.line}"
end

# What roles does PostsController require?
Gatekeeper.registry.for_source(Admin::PostsController).each do |p|
  puts "#{p.roles} #{p.actions}"
end
```

## Testing

Test helpers in `test/test_helpers/gatekeeper_test_helper.rb`:

```ruby
# Policy unit tests
test "editor cascades to author" do
  user = create_member(@gl, role: :editor)
  assert policy_for(user).author?
end

# Role assertion
assert_role @editor, :editor

# Integration tests — assert denied access
test "author cannot destroy posts" do
  sign_in_as @author
  switch_to_newsroom @gl
  assert_denied { delete admin_post_path(@post) }
end

# Assert all actions are gated
assert_all_actions_gated Admin::PostsController
```

Available helpers:

| Helper | Purpose |
|--------|---------|
| `policy_for(user, newsroom:)` | Build a NewsroomPolicy |
| `assert_role(user, role, newsroom:)` | Assert user has specific role |
| `assert_denied { ... }` | Assert request redirected with access denied flash |
| `assert_all_actions_gated(controller)` | Assert all actions covered by authorize |
| `switch_to_newsroom(newsroom)` | Switch admin newsroom context |
| `create_member(newsroom, role:)` | Create a user with a newsroom membership |

## File layout

```
lib/
  gatekeeper.rb               # module + registry singleton + error class
  gatekeeper/
    permission.rb             # value object: roles, source, actions, file, line
    registry.rb               # enumerable Permission collection, chainable queries

app/
  policies/
    newsroom_policy.rb        # single policy: role lookup + boolean helpers

  controllers/
    concerns/
      authorizable.rb         # authorize class method + policy helper + enforcement
```

## Design decisions

**One policy, not one-per-model.** All newsroom-scoped models follow the same
role hierarchy. Per-model policies were identical except for scope — and scope
is the controller's job.

**Declarative controller gates.** `authorize :editor` is greppable, auditable,
and registered for introspection. No hidden `before_action` methods to trace.

**Cascading vs strict.** `editor?` cascades (admin is also an editor) for
controller logic. `authorized?(:editor)` is strict for enforcement. Both are
useful, neither is surprising.

**Scoping in controllers.** "Authors see their posts, editors see all" is
controller-level routing logic, not policy logic. Keeping it in the controller
makes it visible at the point of use.

**No Action objects.** The old system returned `Action` objects bundling booleans
with scopes. In practice, the boolean and the scope were always used separately.
The policy now returns simple booleans; scoping is explicit in the controller.
