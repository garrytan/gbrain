# Security

## Principles

Security code must be **readable by humans, AI agents, and security auditors**. This means:

- **Explicit over dynamic.** No `method_missing`, `define_method`, or metaprogramming in the auth layer. Every permission check should be traceable by reading the code — grep for it, find it, understand it.
- **Introspectable.** The registry can be inspected to see every model-to-policy mapping. Policies are plain Ruby classes with plain methods. A security auditor can enumerate all permission boundaries without running the app.
- **No hidden side effects.** Policies are pure functions of `user:` and `newsroom:`. They don't write to the database, enqueue jobs, or touch `Current`. The caller decides what to do with the answer.
- **Fail loud.** Missing policy registration raises `NoPolicyError`. Failed authorization raises `NotAuthorizedError`. No silent nils, no default-allow.
- **Minimal surface area.** Three classes (Policy, Action, Registry) and one concern (Authorizable). If you can't explain the entire auth system in five minutes, it's too complex.

## Authentication

- **Rails 8 built-in auth** — `has_secure_password`, session cookies via `Authentication` concern
- **Google OAuth** — `OauthController` via `oauth2` gem
- **Magic links** — `generates_token_for :magic_link, expires_in: 15.minutes`
- **Admin access** — `AdminSession` (`app/models/admin_session.rb`) gates admin panel entry. System admins always have access; non-admins need at least one `NewsroomMembership`.

```
Request → Authentication concern → AdminSession → Gatekeeper policies
          (who are you?)           (can you enter?)  (what can you do?)
```

## Authorization (Gatekeeper)

Gatekeeper (`lib/gatekeeper/`) handles authorization. Every permission check returns both a boolean and a scope — "can they?" and "what can they see?" in one call.

Full API documentation: [`lib/gatekeeper/README.md`](../lib/gatekeeper/README.md)

```
┌─────────────────────────────────────────────────┐
│              Gatekeeper                          │
│                                                  │
│  Registry: Post → PostsPolicy                    │
│                                                  │
│  Policy:   PostsPolicy.new(user:, newsroom:)     │
│            ├─ .read   → Action                   │
│            ├─ .write  → Action                   │
│            ├─ .manage → Action                   │
│            └─ .admin  → Action                   │
│                                                  │
│  Action:   .authorized?  .scope  .authorize!     │
└─────────────────────────────────────────────────┘
```

Three classes: **Policy**, **Action**, **Registry**. That's the whole security surface.

### Role hierarchy

```
owner > editor > author > contributor
```

| Level | Minimum role | Typical actions |
|-------|-------------|-----------------|
| `read` | contributor | index, show |
| `write` | author | create |
| `manage` | editor | update, approve, reject |
| `admin` | owner | destroy |

System admins bypass role checks but still get newsroom-scoped results.

### In a controller

Controllers include `Authorizable` which provides the `policy()` helper:

```ruby
policy(Post).manage.authorize!              # check + raise
@posts = policy(Post).read.scope.newest_first  # scoped query
@can_edit = policy(Post).manage.authorized?    # boolean for views
```

### In a job or chat tool

Instantiate policies directly — no controller needed:

```ruby
policy = PostsPolicy.new(user: job.user, newsroom: job.newsroom)
policy.write.authorize!
posts = policy.read.scope.published
```

### Defining a policy

```ruby
# app/policies/posts_policy.rb
class PostsPolicy < NewsroomPolicy
  def scope = Post.where(newsroom:)
end

# app/models/post.rb
class Post < ApplicationRecord
  policy PostsPolicy
end
```

Override thresholds, disable actions, or gate on features:

```ruby
class ElectionsPolicy < NewsroomPolicy
  def scope = Election.where(newsroom:)
  def write = denied
  def admin = denied
  def enabled? = feature_enabled?(:elections)
end
```

## Newsroom isolation

Every admin query MUST be scoped to the current newsroom via `policy(Model).read.scope`. Never use `Model.all` or `Model.find(id)` without verifying newsroom membership.

The correct pattern for loading a single record:

```ruby
# Good — scope first, then find within scope
@post = policy(Post).read.scope.find(params[:id])

# Good — find globally (e.g. by slug), then verify scope
@post = Post.find_by_slug(params[:id])
raise ActiveRecord::RecordNotFound unless policy(Post).read.scope.exists?(id: @post.id)

# Bad — no newsroom check, cross-newsroom data leak
@post = Post.find(params[:id])
```

## Mandatory test coverage

**Every controller action behind auth MUST have a test proving the gate works.** This is non-negotiable. We've had bugs where:
- Contributors could create/update/destroy posts (no action-level gates)
- Admins scoped to Newsroom A could access Newsroom B posts (no scope verification)
- `newsroom_id` in params could reassign records across newsrooms

### What to test for every authorized controller

For each controller that uses Gatekeeper policies, tests MUST cover:

1. **Role denial** — each role level that should be denied IS denied
2. **Role access** — each role level that should have access DOES have access
3. **Cross-newsroom isolation** — a user in Newsroom A cannot access Newsroom B records
4. **Param injection** — `newsroom_id` in params cannot reassign records

Use the test helpers in `test/test_helpers/gatekeeper_test_helper.rb`:

```ruby
# Policy unit tests
assert_authorized @editor, Post, :manage
refute_authorized @author, Post, :admin

# Integration tests — HTTP-level denial
sign_in_as @contributor
switch_to_newsroom @gl
assert_denied { post admin_posts_path, params: { post: { title: "x" } } }
```

See `test/integration/admin_newsroom_security_test.rb` for the reference pattern.

### Available test helpers

| Helper | Purpose |
|--------|---------|
| `policy_as(user, model, newsroom:)` | Build a policy instance |
| `assert_authorized(user, model, level, newsroom:)` | Assert permission granted |
| `refute_authorized(user, model, level, newsroom:)` | Assert permission denied |
| `assert_denied { ... }` | Assert request redirected with access denied flash |
| `switch_to_newsroom(newsroom)` | Switch admin newsroom context |
| `create_member(newsroom, role:)` | Create a user with a newsroom membership |

## Adding authorization to a new controller

1. Define a policy in `app/policies/` (extend `NewsroomPolicy`, implement `scope`)
2. Register it on the model: `policy MyPolicy`
3. In the controller, use `policy(Model).level.authorize!` in before_actions
4. Use `policy(Model).read.scope` for index/listing queries
5. Write tests: role denial, role access, cross-newsroom isolation, param injection
6. Add a section to `test/integration/admin_newsroom_security_test.rb` for the new controller

## File layout

| Path | Purpose |
|------|---------|
| `lib/gatekeeper.rb` | Module entry point, registry singleton, error classes |
| `lib/gatekeeper/policy.rb` | Base policy class with role hierarchy |
| `lib/gatekeeper/action.rb` | Immutable value object (authorized? + scope + authorize!) |
| `lib/gatekeeper/registry.rb` | Model → policy map |
| `lib/gatekeeper/model.rb` | AR concern for `policy PostsPolicy` registration |
| `app/policies/` | One policy per domain (PostsPolicy, etc.) |
| `app/policies/newsroom_policy.rb` | Common base for newsroom-scoped policies |
| `app/controllers/concerns/authorizable.rb` | `policy()` helper + error rescue |
| `app/models/admin_session.rb` | Admin panel access gate + newsroom switching |
| `test/test_helpers/gatekeeper_test_helper.rb` | Test helpers |
| `test/integration/admin_newsroom_security_test.rb` | Cross-cutting security tests |

## Mistakes to avoid

- **Don't skip the registry.** Every model with a policy must declare `policy MyPolicy`. Missing registration raises `NoPolicyError` — this is intentional.
- **Don't bypass newsroom scoping.** Always use `policy(Model).read.scope`, never `Model.all`.
- **Don't use `Current.newsroom` in policies.** Policies take `newsroom:` as a constructor argument. The controller's `policy()` helper wires in `Current.newsroom` — policies themselves are Current-free.
- **Don't check authorization after loading records.** Scope the query first. This prevents cross-newsroom data leaks.
- **Don't ship a controller without auth tests.** Every action, every role boundary, every newsroom boundary.
