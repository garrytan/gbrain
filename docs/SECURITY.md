# Security

## Principles

Security code must be **readable by humans, AI agents, and security auditors**. This means:

- **Explicit over dynamic.** No `method_missing`, `define_method`, or metaprogramming in the auth layer. Every permission check should be traceable by reading the code — grep for it, find it, understand it.
- **Introspectable.** `permit` declarations are greppable. A security auditor can find every controller's role requirements without running the app.
- **No hidden side effects.** Authorization checks the membership role. It doesn't write to the database, enqueue jobs, or touch `Current`. The caller decides what to do with the answer.
- **Fail loud.** Missing membership or wrong role raises `Authorizable::NotAuthorizedError`. No silent nils, no default-allow.
- **Minimal surface area.** One concern (`Authorizable`), one helper (`current_newsroom_membership`), `permit` declarations. That's it.

## Authentication

- **Rails 8 built-in auth** — `has_secure_password`, session cookies via `Authentication` concern
- **Google OAuth** — `OauthController` via `oauth2` gem
- **Magic links** — `generates_token_for :magic_link, expires_in: 15.minutes`
- **Admin access** — `AdminSession` (`app/models/admin_session.rb`) gates admin panel entry. System admins always have access; non-admins need at least one `NewsroomMembership`.

```
Request → Authentication concern → AdminSession → permit declarations
          (who are you?)           (can you enter?)  (what can you do?)
```

## API Authentication

- **Bearer token** — `Api::BaseController` reads `Authorization: Bearer <token>`, compares with `secure_compare` against a credential key. Each API has its own key (`api.article_submission_key`, `api.tools_key`).
- **Rate limiting** — Per-IP counter via `Rails.cache`, 1-minute window. Default 60 req/min, `Api::ToolsController` overrides to 120.
- **Write gating** — `Api::ToolsController` restricts remote writes to `API_WRITE_TOOLS` allowlist (currently only `ingest_url`). Member-facing write tools (`set_address`, `set_user_name`) are blocked to prevent admin profile mutation.
- **Network access** — Tools API authenticated via Bearer token over HTTPS, with separate credentials per environment (dev, staging, prod).

## Authorization

Controllers declare access with `permit`:

```ruby
class Admin::PostsController < Admin::BaseController
  permit roles: [:admin]
  permit roles: [:editor, :admin], except: [:destroy]
  permit roles: [:author, :editor, :admin], only: [:index, :show, :create]

  def index
    @posts = posts_scope.newest_first
  end

  private

  def posts_scope
    scope = Post.where(newsroom: Current.newsroom)
    scope = scope.where(author: current_user) if current_newsroom_membership&.author?
    scope
  end
end
```

### How it works

1. `Authorizable` concern (included via `Admin::BaseController`) installs a `before_action`
2. Super admins (`current_user.admin?`) bypass all checks
3. If the controller has **no** `permit` declarations, non-super-admins are denied (default-deny)
4. For each action, it finds applicable `permit` declarations
5. Checks `current_newsroom_membership.role` against the permitted roles
6. No membership = denied. Wrong role = denied.

**Default-deny:** Controllers without `permit` declarations are super-admin-only. This ensures that as we open the admin panel to newsroom members, undeclared controllers stay locked down. To grant non-super-admin access, add explicit `permit` declarations.

### Roles

```
author < editor < admin
```

| | Author | Editor | Admin | Super Admin |
|---|---|---|---|---|
| Read all posts | own only | yes | yes | all newsrooms |
| Create posts | yes | yes | yes | yes |
| Update posts | own only | yes | yes | yes |
| Delete posts | no | no | yes | yes |
| Manage memberships | no | no | yes | yes |

**No implicit cascading.** If editors can access an action, you must list `:editor` in the roles. `permit roles: [:editor, :admin]` — not `permit role: :editor` with hidden "and above" logic.

**Super admin** = `user.admin?` flag. Bypasses all permit checks entirely.

### Scoping

Use `current_newsroom_membership` for role-based scoping:

```ruby
def posts_scope
  scope = Post.where(newsroom: Current.newsroom)
  scope = scope.where(author: current_user) if current_newsroom_membership&.author?
  scope
end
```

The enum on `NewsroomMembership` gives you `.author?`, `.editor?`, `.admin?` for free.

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

For each controller that uses `permit`, tests MUST cover:

1. **Role denial** — each role level that should be denied IS denied
2. **Role access** — each role level that should have access DOES have access
3. **Cross-newsroom isolation** — a user in Newsroom A cannot access Newsroom B records
4. **Param injection** — `newsroom_id` in params cannot reassign records

Use the test helpers in `test/test_helpers/authorization_test_helper.rb`:

```ruby
# Integration tests — HTTP-level denial
sign_in_as create_member(@gl, role: :author)
switch_to_newsroom @gl
assert_denied { delete admin_post_path(@post) }
```

See `test/integration/admin_newsroom_security_test.rb` for the reference pattern.

### Available test helpers

| Helper | Purpose |
|--------|---------|
| `assert_denied { ... }` | Assert request redirected with access denied flash |
| `assert_all_actions_permitted(controller)` | Assert all actions covered by permit declarations |
| `switch_to_newsroom(newsroom)` | Switch admin newsroom context |
| `create_member(newsroom, role:)` | Create a user with a newsroom membership |

## Adding authorization to a new controller

1. Add `permit` declarations in the controller (roles + action constraints)
2. Use `current_newsroom_membership` for role-based scoping
3. Write tests: role denial, role access, cross-newsroom isolation, param injection
4. Add a section to `test/integration/admin_newsroom_security_test.rb` for the new controller

## File layout

| Path | Purpose |
|------|---------|
| `app/controllers/concerns/authorizable.rb` | `permit` class method + `current_newsroom_membership` helper + enforcement |
| `app/models/admin_session.rb` | Admin panel access gate + newsroom switching |
| `app/models/newsroom_membership.rb` | Roles (admin/editor/author) scoped to newsrooms |
| `test/test_helpers/authorization_test_helper.rb` | Test helpers |
| `test/integration/admin_newsroom_security_test.rb` | Cross-cutting security tests |

## Mistakes to avoid

- **Don't bypass newsroom scoping.** Always scope queries to `Current.newsroom`, never use `Model.all`.
- **Don't check authorization after loading records.** Scope the query first. This prevents cross-newsroom data leaks.
- **Don't ship a controller without auth tests.** Every action, every role boundary, every newsroom boundary.
- **Don't forget `permit` declarations.** An admin controller without `permit` is super-admin-only (default-deny). To grant non-super-admin access, add explicit declarations. A static coverage test (`test/controllers/admin/authorization_coverage_test.rb`) ensures every admin controller is either declared or on the allowlist.
