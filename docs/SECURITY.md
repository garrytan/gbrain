# Security

## Principles

Security code must be **readable by humans, AI agents, and security auditors**. This means:

- **Explicit over dynamic.** No `method_missing`, `define_method`, or metaprogramming in the auth layer. Every permission check should be traceable by reading the code — grep for it, find it, understand it.
- **Introspectable.** The Registry can be enumerated to see every controller's role requirements. Policies are plain Ruby classes with plain methods. A security auditor can enumerate all permission boundaries without running the app.
- **No hidden side effects.** The policy is a pure function of `user:` and `newsroom:`. It doesn't write to the database, enqueue jobs, or touch `Current`. The caller decides what to do with the answer.
- **Fail loud.** Failed authorization raises `NotAuthorizedError`. No silent nils, no default-allow.
- **Minimal surface area.** One policy (NewsroomPolicy), one concern (Authorizable), one registry. If you can't explain the entire auth system in five minutes, it's too complex.

## Authentication

- **Rails 8 built-in auth** — `has_secure_password`, session cookies via `Authentication` concern
- **Google OAuth** — `OauthController` via `oauth2` gem
- **Magic links** — `generates_token_for :magic_link, expires_in: 15.minutes`
- **Admin access** — `AdminSession` (`app/models/admin_session.rb`) gates admin panel entry. System admins always have access; non-admins need at least one `NewsroomMembership`.

```
Request → Authentication concern → AdminSession → Gatekeeper authorize
          (who are you?)           (can you enter?)  (what can you do?)
```

## Authorization (Gatekeeper v2)

Gatekeeper (`lib/gatekeeper/`) handles authorization. A single `NewsroomPolicy` answers "what role does this user have in this newsroom?" Controllers declare access requirements with `authorize`.

Full API documentation: [`lib/gatekeeper/README.md`](../lib/gatekeeper/README.md)

```
┌───────────────────────────────────────────────────────┐
│                    Gatekeeper v2                       │
│                                                       │
│  NewsroomPolicy        role lookup + boolean helpers   │
│    .role .admin? .editor? .author? .super_admin?      │
│    .authorized?(:editor, :admin)                      │
│                                                       │
│  authorize :editor     declarative controller gates   │
│                        registers + enforces            │
│                                                       │
│  Registry              enumerable, queryable           │
│    .for(:editor)       audit by role                   │
│    .for_source(ctrl)   audit by controller             │
└───────────────────────────────────────────────────────┘
```

### Roles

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

System admins (`user.admin?`) bypass role checks but still get newsroom-scoped results.

### In a controller

Controllers declare access with the `authorize` class method:

```ruby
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
```

The `policy` helper (no arguments) returns a `NewsroomPolicy` for the current user and newsroom.

### In a job or service

Instantiate the policy directly — no controller needed:

```ruby
policy = NewsroomPolicy.new(user: job.user, newsroom: job.newsroom)
policy.editor?       # => true
policy.authorized?(:editor)  # => true
```

## Newsroom isolation

Every admin query MUST be scoped to the current newsroom. Never use `Model.all` or `Model.find(id)` without verifying newsroom membership.

The correct pattern for loading a single record:

```ruby
# Good — scope first, then find within scope
@post = posts_scope.find(params[:id])

# Good — find globally (e.g. by slug), then verify scope
@post = Post.find_by_slug(params[:id])
raise ActiveRecord::RecordNotFound unless posts_scope.exists?(id: @post.id)

# Bad — no newsroom check, cross-newsroom data leak
@post = Post.find(params[:id])
```

## Mandatory test coverage

**Every controller action behind auth MUST have a test proving the gate works.** This is non-negotiable. We've had bugs where:
- Authors could update/destroy posts (no action-level gates)
- Admins scoped to Newsroom A could access Newsroom B posts (no scope verification)
- `newsroom_id` in params could reassign records across newsrooms

### What to test for every authorized controller

For each controller that uses `authorize`, tests MUST cover:

1. **Role denial** — each role level that should be denied IS denied
2. **Role access** — each role level that should have access DOES have access
3. **Cross-newsroom isolation** — a user in Newsroom A cannot access Newsroom B records
4. **Param injection** — `newsroom_id` in params cannot reassign records

Use the test helpers in `test/test_helpers/gatekeeper_test_helper.rb`:

```ruby
# Policy unit tests
test "editor cascades to author" do
  user = create_member(@gl, role: :editor)
  assert policy_for(user).author?
end

# Integration tests — HTTP-level denial
sign_in_as create_member(@gl, role: :author)
switch_to_newsroom @gl
assert_denied { delete admin_post_path(@post) }
```

See `test/integration/admin_newsroom_security_test.rb` for the reference pattern.

### Available test helpers

| Helper | Purpose |
|--------|---------|
| `policy_for(user, newsroom:)` | Build a NewsroomPolicy |
| `assert_role(user, role, newsroom:)` | Assert user has specific role |
| `assert_denied { ... }` | Assert request redirected with access denied flash |
| `assert_all_actions_gated(controller)` | Assert all actions covered by authorize |
| `switch_to_newsroom(newsroom)` | Switch admin newsroom context |
| `create_member(newsroom, role:)` | Create a user with a newsroom membership |

## Adding authorization to a new controller

1. Add `authorize` declarations in the controller (roles + action constraints)
2. Use `policy.editor?` / `policy.admin?` for scoping logic
3. Write tests: role denial, role access, cross-newsroom isolation, param injection
4. Add a section to `test/integration/admin_newsroom_security_test.rb` for the new controller

## File layout

| Path | Purpose |
|------|---------|
| `lib/gatekeeper.rb` | Module entry point, registry singleton, error class |
| `lib/gatekeeper/permission.rb` | Value object: roles, source, actions, file, line |
| `lib/gatekeeper/registry.rb` | Enumerable Permission collection, chainable queries |
| `app/policies/newsroom_policy.rb` | Single policy: role lookup + boolean helpers |
| `app/controllers/concerns/authorizable.rb` | `authorize` class method + `policy` helper + enforcement |
| `app/models/admin_session.rb` | Admin panel access gate + newsroom switching |
| `test/test_helpers/gatekeeper_test_helper.rb` | Test helpers |
| `test/integration/admin_newsroom_security_test.rb` | Cross-cutting security tests |

## Mistakes to avoid

- **Don't bypass newsroom scoping.** Always scope queries to `Current.newsroom`, never use `Model.all`.
- **Don't use `Current.newsroom` in policies.** The policy takes `newsroom:` as a constructor argument. The controller's `policy` helper wires in `Current.newsroom` — the policy itself is Current-free.
- **Don't check authorization after loading records.** Scope the query first. This prevents cross-newsroom data leaks.
- **Don't ship a controller without auth tests.** Every action, every role boundary, every newsroom boundary.
- **Don't forget `authorize` declarations.** An admin controller without `authorize` has no Gatekeeper enforcement. Use `assert_all_actions_gated` in tests to catch this.
