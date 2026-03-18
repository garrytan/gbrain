---
status: ready to deploy
branch: bradgessler/features-and-roles
---

# Phase 1: Multiple Frontends via Outlets

**What it is:** Two products sharing one codebase, distinguished by hostname.
**Deploy risk:** Hostname resolution behind Fly proxy, CSS conflicts between outlets, view path resolution.

## What Shipped (on branch)

### Outlet modules (`app/outlets/`)

Stateless Ruby modules that define how each product presents itself. No DB state, no instances.

```
app/outlets/
  hosted.rb          # Registration concern + shared behavior + discovery
  garrys_list.rb     # GL config (host, features, colors, logo)
  root_access.rb     # RA config (host, features, colors, logo, view_path)
```

**Discovery:** `Outlets::Hosted.all` uses `Dir.glob` to scan `app/outlets/*.rb` and constantize each.
No `@all` array, no `load_all!` method. Two files, nanoseconds.

**Lookup:** `Outlets::Hosted.for_host(hostname)` scans all outlets, matches on `.host`, falls back to GL.
`Outlets::Hosted.for_outlet(key)` matches on `.outlet_key` (used by Newsroom model).

**Module methods:** Each module `include Outlets::Hosted` which triggers `mod.extend(mod)` — promotes
instance methods to module methods. Methods defined after the include resolve at call time via ancestor chain.
[Pattern reference](https://beautifulruby.com/code/framework-detection).

### Hostname routing

```ruby
# app/controllers/application_controller.rb
def set_current_outlet
  if Rails.env.development? && session[:dev_outlet].present?
    Current.outlet = Outlets::Hosted.for_host(session[:dev_outlet])
  else
    Current.outlet = Outlets::Hosted.for_host(request.host)
  end
  prepend_view_path(Current.outlet.view_path) if Current.outlet.view_path
  Current.newsroom = Newsroom.find_by!(outlet_module: Current.outlet.outlet_key)
end
```

- Production: `request.host` (from HTTP `Host` header, preserved through Fly proxy)
- Development: session override via dev toolbar dropdown
- `find_by!` (strict) — raises if newsroom missing, catches config drift early

### RA views

RA overrides views where it differs. Everything else falls through to `app/views/`.

```
app/outlets/root_access/views/
  layouts/application.html.erb    # dark layout, own fonts/CSS
  pages/home.html.erb             # hero + sidebar + card grid
  posts/show.html.erb             # magazine article layout
  shared/_navbar.html.erb         # category nav
  shared/_footer.html.erb         # minimal dark footer
```

### Theming

Outlet modules expose color methods used by `Newsroom::Theme` for admin CSS variables:

```ruby
# On each outlet module:
def accent_color   = "#B04A32"   # GL: earth red, RA: orange
def sidebar_bg     = "#2F2C27"   # GL: dark earth, RA: near-black
def content_bg     = "#f5f3f0"   # GL: warm fog, RA: white
# ... plus card_bg, border_color, border_subtle, neutral_bg, text_primary/secondary/muted
```

### Dev toolbar

`Dev::OutletsController#update` — dropdown in dev toolbar switches outlet via session.
Also syncs admin newsroom to match (calls `AdminSession#switch_newsroom`).

### Test infrastructure

`OutletTestHelper` in `test/test_helpers/outlet_test_helper.rb`:
- Default: every test runs as GL
- `with_outlet(Outlets::RootAccess) { ... }` for RA-specific assertions
- Integration tests use `host!("rootaccess.com")` for hostname-based routing

## Deploy Risks

| Risk | Mitigation |
|------|------------|
| `request.host` wrong behind Fly proxy | Verify with deploy checklist curl commands (see `deploy-checklist.md`) |
| RA view path not found → 500 | `view_path` returns nil for GL (no prepend), raises for missing RA templates |
| CSS conflicts (GL Tailwind bleeds into RA) | RA has own layout with overrides, GL colors use CSS variables |
| Unknown hostname hits prod | Falls back to GL (safe default) |
| `find_by!` on newsroom raises in test env | Fixtures must include both newsrooms |

## Decisions Made

| Decision | Rationale |
|----------|-----------|
| Modules, not classes | Outlets are stateless config. No instances needed. |
| Dir.glob discovery, not `@all` array | Simpler, no registration step, no load order issues |
| `find_by!` (strict) for Current.newsroom | Catch config drift early — better to 500 than silently nil |
| Single GL layout + separate RA layout | Products look fundamentally different — shared layout would be conditionals everywhere |
| Colors on outlet modules | Admin theming needs per-outlet colors. Modules are the config layer. |
| `outlet_key` = module name demodulized | Clean string binding between Newsroom DB record and Ruby module |
