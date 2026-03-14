# Outlets

**Purpose:** How multi-site works. Outlet modules, view resolution, dev switching, testing.
**When to read:** Before ANY work on outlets, multi-site views, or outlet-specific features.
**Last updated:** 2026-03-14

## What's an Outlet?

An outlet is a public-facing product identity — a website with its own hostname, branding, layout, and feature set. Currently two:

- **Garry's List** (`garryslist.org`) — civic engagement platform
- **Root Access** (`rootaccess.com`) — YC-style tech publication

Same codebase, same database, same content. Different presentation.

## Architecture

```
Request (hostname: rootaccess.com)
     │
     ▼
Outlets::Hosted.for_host("rootaccess.com")   ← scan 2-element @all array
     │
     ▼
Current.outlet = Outlets::RootAccess          ← module, pure config
     │
     ├──► prepend_view_path(outlet.view_path) ← RA views override GL views
     ├──► site.site_name in views             ← "Root Access"
     └──► site.feature?(:chat)               ← false for RA
```

## Outlet Modules

Location: `app/outlets/outlets/`

```
app/outlets/outlets/
  hosted.rb            # Outlets::Hosted — registration + shared behavior
  garrys_list.rb       # Outlets::GarrysList
  root_access.rb       # Outlets::RootAccess
```

Each outlet `include Outlets::Hosted` at the top. The `included` hook:
1. Calls `mod.extend(mod)` — promotes instance methods to module methods
2. Registers the module in `@all` for host lookup

Methods defined after the `include` are resolved at call time via the ancestor chain. [Pattern reference](https://beautifulruby.com/code/framework-detection).

### Required interface

Every outlet must implement:

| Method | Type | Example |
|--------|------|---------|
| `host` | String | `"rootaccess.com"` |
| `site_name` | String | `"Root Access"` |
| `tagline` | String | `"TBD"` |
| `twitter_handle` | String | `"@rootaccess"` |
| `og_image` | String | `"og-root-access.png"` (asset name) |
| `logo` | String | `"logo-root-access.png"` (asset name) |
| `logo_dark` | String | `"logo-root-access-dark.png"` (asset name) |
| `features` | Array<String> | `%w[posts x_threads voice]` |
| `view_path` | Pathname or nil | `Rails.root.join("app/outlets/outlets/root_access/views")` |

Shared behavior from `Outlets::Hosted`:

| Method | Derived from |
|--------|-------------|
| `base_url` | `"https://#{host}"` |
| `feature?(f)` | `features.include?(f.to_s)` |

### Adding a new outlet

1. Create `app/outlets/outlets/my_outlet.rb`:
   ```ruby
   module Outlets::MyOutlet
     include Outlets::Hosted

     def host      = "myoutlet.com"
     def site_name = "My Outlet"
     # ... all required methods
   end
   ```
2. Add placeholder assets (`logo-my-outlet.png`, etc.)
3. Create a test subclass (see Testing section below)
4. Optionally create outlet-specific views in `app/outlets/outlets/my_outlet/views/`

## View Resolution

GL views live in `app/views/` (the Rails default). Outlet-specific views live under the outlet directory and are prepended via `prepend_view_path`:

```
app/outlets/outlets/root_access/
  views/
    layouts/application.html.erb    ← RA's dark layout
    pages/home.html.erb             ← RA's magazine homepage
```

Resolution order for an RA request:
1. `app/outlets/outlets/root_access/views/pages/home.html.erb` — **found? use it**
2. `app/views/pages/home.html.erb` — **fallback to GL**

RA only overrides views where it differs. Everything else (admin, auth, API) falls through to GL.

### The `site` helper

In views, use `site` (not `Current.outlet`) to access outlet config:

```erb
<title><%= site.site_name %></title>
<%= image_tag site.logo, alt: site.site_name %>
```

Defined in `ApplicationHelper`:
```ruby
def site = Current.outlet
```

## Dev Switching

The dev toolbar has an outlet dropdown. Switching sets `session[:dev_outlet]` to the outlet's hostname. The `set_current_outlet` before_action checks for this session override before falling back to `request.host`.

Production always uses hostname. Dev defaults to GL until you pick an outlet.

Route: `POST /dev/set_outlet` (only available when `DevToolbarHelper.enabled?`)

## Testing

See [TESTING.md — Outlet Tests](TESTING.md#outlet-tests) for the full pattern.

Key points:
- `Outlets::TestCase` — base unit test class, parameterized by outlet
- `Outlets::IntegrationTestCase` — base integration test class, parameterized by outlet
- Subclass + set `self.outlet` to bind a suite to an outlet
- Override individual tests where an outlet diverges from defaults
- No hardcoded strings — assertions driven from the outlet module
- `with_outlet(Outlets::RootAccess) { ... }` for ad-hoc outlet switching in any test

## What's NOT Here Yet

- **View data interface** — outlet views currently access raw instance variables and helpers from GL. Need an explicit interface so outlet views only access what they're given. Implementation TBD (presenters, view models, or something else). See [master plan Phase 2b](../plans/multi-tenancy/MASTER_PLAN.md).
- **Newsroom model** — DB record for content ownership/scoping. See [master plan Phase 2c](../plans/multi-tenancy/MASTER_PLAN.md).
- **Feature gates** — `require_feature!` controller concern. See [master plan Phase 3](../plans/multi-tenancy/MASTER_PLAN.md).
