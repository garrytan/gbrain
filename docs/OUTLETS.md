# Outlets

**Purpose:** How multi-site works. Outlet modules, view resolution, dev switching, newsroom scoping, page caches, testing.
**When to read:** Before ANY work on outlets, multi-site views, controllers under `Outlet::`, `for_outlet` scopes, page caches, or outlet-specific features.
**Last updated:** 2026-04-25

## What's an Outlet?

An outlet is a public-facing product identity — a website with its own hostname, branding, layout, and feature set. Currently two:

- **Garry's List** (`garryslist.org` prod, `garryslist.dev` staging) — civic engagement platform
- **Root Access** (`root.ycombinator.com` prod, `root.ycstage.com` staging) — YC publication

Same codebase, same database, different content (each outlet has its own newsroom).

## Architecture

```
Request (hostname: root.ycombinator.com)
     │
     ▼
Outlets::Hosted.for_host("root.ycombinator.com")  ← scan @all (filename-based registry)
     │
     ▼
Current.outlet   = Outlets::RootAccess            ← module, pure config
Current.newsroom = Current.outlet.newsroom        ← AR row via outlet_module FK
     │
     ├──► prepend_view_path(outlet.view_path) ← outlet views override default
     ├──► site.site_name in views             ← "Root Access"
     ├──► site.feature?(:chat)               ← false for RA
     ├──► Post.for_outlet → posts in this newsroom only
     └──► Outlets::PageCache.read_key(:homepage) → "homepage_body:RootAccess"
```

## Outlet Modules

Location: `app/outlets/`

```
app/outlets/
  hosted.rb            # Outlets::Hosted — registration + shared behavior + newsroom bridge
  gate.rb              # Outlets::Gate — pre-launch wall config (code-protected access)
  page_cache.rb        # Outlets::PageCache — per-outlet cache invalidation
  garrys_list.rb       # Outlets::GarrysList
  root_access.rb       # Outlets::RootAccess
  garrys_list/assets/  # Per-outlet assets (logos, images, optional CSS)
  root_access/assets/  # Same
```

Each outlet `include Outlets::Hosted` at the top. The `included` hook calls `mod.extend(mod)` to promote instance methods to module methods. Methods defined after the `include` are resolved at call time via the ancestor chain. [Pattern reference](https://beautifulruby.com/code/framework-detection).

Files in `app/outlets/` that aren't outlets (`hosted`, `gate`, `page_cache`) MUST be listed in `Outlets::Hosted::NON_OUTLET_FILES`, otherwise `for_host` tries to call `.host` on them and crashes.

### Required interface

Every outlet must implement (or inherit defaults from `Outlets::Hosted`):

| Method | Type | Example |
|--------|------|---------|
| `host` | String | `Rails.env.production? ? "root.ycombinator.com" : "root.ycstage.com"` |
| `site_name` | String | `"Root Access"` |
| `tagline` | String | `"For the rebellious technologists building the next platform shift."` |
| `og_image` | String | `"root_access/assets/images/og.png"` |
| `logo` / `logo_dark` | String | `"root_access/assets/images/logo.png"` |
| `features` | Array<String> | `%w[posts x_threads voice]` |
| `view_path` | Pathname or nil | `Rails.root.join("app/outlets/root_access/views")` |
| `gate` | `Outlets::Gate` or nil | code-protected wall (defaults: `staging` code in `Rails.env.staging?`) |

Shared behavior from `Outlets::Hosted`:

| Method | Derived from |
|--------|-------------|
| `outlet_key` | `name.demodulize` (e.g. `"RootAccess"`) |
| `base_url` | `"https://#{host}"` |
| `feature?(f)` | `features.include?(f.to_s)` |
| `newsroom` | `Newsroom.find_by!(outlet_module: outlet_key)` (NOT memoized — see below) |
| `stylesheet` | per-outlet CSS at `app/outlets/<outlet>/assets/<outlet>/style.css` if present |
| `theme_color` | defaults to `accent_color` (mobile browser chrome) |

`outlet.newsroom` is intentionally not memoized at the module level — module ivars survive across requests, test transactions, and dev reloads, masking stale data. `ApplicationController#set_current_outlet` calls `outlet.newsroom` once per request and stashes the result in `Current.newsroom`. The `for_outlet` scopes prefer `Current.newsroom` so the hot path stays at one DB query.

### Adding a new outlet

1. Create `app/outlets/my_outlet.rb`:
   ```ruby
   module Outlets::MyOutlet
     include Outlets::Hosted

     def host      = "myoutlet.com"
     def site_name = "My Outlet"
     # ... all required methods
   end
   ```
2. Add a `Newsroom` row in a migration with `outlet_module: "MyOutlet"` (must match `outlet_key` exactly).
3. Add per-outlet assets at `app/outlets/my_outlet/assets/my_outlet/{images,style.css}`.
4. Create a test subclass (see Testing section).
5. Optionally create outlet-specific views in `app/outlets/my_outlet/views/`.

## Public-facing controllers (`Outlet::` namespace)

All anonymous-visitor read endpoints live under `app/controllers/outlet/`:

```
app/controllers/outlet/
  base_controller.rb     # parent for all public-facing controllers
  pages_controller.rb    # homepage, member feed, capture_email, static pages
  posts_controller.rb    # /posts, /posts/:slug, /posts/feed.rss
  stories_controller.rb  # /stories, /stories/:id
  channels_controller.rb # /channels
  search_controller.rb   # /search
```

`Outlet::BaseController` does two things:
1. Inherits the full `ApplicationController` stack (auth, gate, outlet resolution).
2. Overrides `local_prefixes` so view templates resolve from the un-namespaced path (`app/views/posts/show.html.erb`) with fallback to the namespaced path (`app/views/outlet/posts/show.html.erb` for future per-outlet view overrides). Uses Rails' documented `local_prefixes` hook so it composes with `prepend_view_path`.

Routes are unchanged — `posts_path`, `root_path`, `feed_path`, etc. still work. The routes file points action handlers at `outlet/foo` controllers via `controller: "outlet/foo"`.

## Per-newsroom voice + editorial focus (Schema E, 2026-04-27)

Each `Newsroom` row carries:

- `default_author_id` — FK to `User`. The default author for posts generated in this newsroom. `PostPromptBuilder.resolve_author` falls back to this user when no per-post author override is set, so voice resolution flows naturally through `WritingVoice.primary_for(default_author)`. Voices are managed in Odo (`/admin/odo/users/:user_id/voices`) and stay per-user — a YC partner who writes for both newsrooms keeps one voice across them.
- `editorial_focus` — JSONB rubric:
  ```json
  {
    "audience_description": "Founders, early-stage operators, and YC alumni",
    "include_topics": ["startup operations", "venture mechanics", ...],
    "exclude_topics": ["local civic content", "personal/lifestyle"],
    "tone_notes": "founder-direct; specific examples; respect the reader's time",
    "worthiness_threshold": "would a YC founder forward this to their cofounder"
  }
  ```
  `PostPromptBuilder` interpolates `audience_description`, `include_topics`, `exclude_topics`, and `tone_notes` into the prompt opening. `PostWorthinessEvaluator` reads the include/exclude lists + `worthiness_threshold` for its rubric. Editorial tweaks land as a seed migration, not a code change.

GL is seeded with the values ported from the previous hardcoded `PostWorthinessEvaluator` rubric. RA ships with a placeholder focus (`founder-direct` tone) and `default_author_id = nil` until an editor is assigned; in the interim the existing `User.garry_tan` fallback in `VoicePromptConcern` fires.

## Newsroom scoping (`for_outlet`)

`Post`, `Story`, and `Channel` each have a `for_outlet` scope:

```ruby
Post.for_outlet                          # Current.outlet's newsroom (default)
Post.for_outlet(Outlets::RootAccess)     # explicit, for jobs/admin
Post.for_outlet.published.newest_first   # composes with other scopes
```

The scope raises `ArgumentError` if `Current.outlet` is nil and no override is passed — loud failure beats silent empty result. Hot-path optimization: when scoping to `Current.outlet`, uses `Current.newsroom` (already loaded by `set_current_outlet`) so the scope adds zero extra queries per invocation.

`SearchService.new(query, outlet:)` takes the same kwarg and threads `newsroom_id` into all SQL queries (including the semantic-fallback path).

**Don't add new public-read code paths without `for_outlet`.** Public controllers MUST inherit from `Outlet::BaseController` AND scope every model query.

## Per-outlet page caches (`Outlets::PageCache`)

Every cached page is keyed per outlet (`homepage_body:RootAccess`, `post_show:GarrysList/some-slug`). `Outlets::PageCache` is the only place the app builds and invalidates these keys:

```ruby
Outlets::PageCache.read_key(:homepage)                       # build a fetch-side key
Outlets::PageCache.invalidate_listings(:homepage, :feed)     # subset across all outlets
Outlets::PageCache.invalidate_listings                       # all 4 listing pages, all outlets
Outlets::PageCache.invalidate_post_show(slug, outlet_key)    # ONE outlet's post-show cache
Outlets::PageCache.invalidate_story_show(id, outlet_key)     # ONE outlet's story-show cache
Outlets::PageCache.invalidate_all                            # admin nuke (everything)
```

The post/story show invalidations take `outlet_key` because each post/story belongs to exactly ONE outlet (via `newsroom.outlet_module`) — so we delete one key, not N. Callers pass `post.newsroom.outlet_module` (or `nil` if the newsroom is gone, in which case PageCache silently no-ops).

`Post.show_cache_key(slug, outlet_key)` raises `ArgumentError` if `outlet_key` is blank (jobs/rake tasks must pass it explicitly so we never produce `"post_show:/<slug>"` garbage keys).

## View Resolution

Default views live in `app/views/`. Outlet-specific views live under `app/outlets/<outlet>/views/` and are prepended via `prepend_view_path` per request:

```
app/outlets/root_access/views/
  layouts/application.html.erb    ← RA's dark layout
  pages/home.html.erb             ← RA's magazine homepage
```

Resolution order for an RA request to `Outlet::PagesController#home`:
1. `app/outlets/root_access/views/pages/home.html.erb` — outlet-specific, **found? use it**
2. `app/views/pages/home.html.erb` — fallback to default

RA only overrides views where it differs. Everything else (admin, auth, API) falls through to defaults.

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

- **View data interface** — outlet views currently access raw instance variables and helpers from the default controllers. Need an explicit interface so outlet views only access what they're given. Implementation TBD (presenters, view models, or something else).
- **Admin controller newsroom scoping** — `for_outlet` covers public-read paths, but admin controllers still have unscoped queries. See `TODOS.md` `## Multi-Tenancy & Newsroom Scoping`.
- **PagePosition per-outlet pinning** — `(page, position)` is globally unique today, so RA admin can't pin to position 1 if GL has pinned it. Becomes a "Frontpage" tab inside the newsroom UI in a follow-up.
- **Explicit outlet registry** — `Outlets::Hosted.all` scans `app/outlets/*.rb` with a `NON_OUTLET_FILES` blocklist, which is fragile (a new file there crashes `for_host`). Convert to `OUTLETS = [Outlets::GarrysList, Outlets::RootAccess]`.
- **Feature gates** — a `require_feature!` controller concern that 404s requests for features the current outlet doesn't enable. Today features are advisory (rendered conditionally in views).
