---
status: shipped
branch: bradgessler/outlets
---

# Phase 1: Outlet Modules + Shared Layout

**Goal:** Prove that the same content renders through two different presentations. Zero data-layer changes.

**Depends on:** Nothing — this is the foundation.

## What Ships

1. **Outlet modules** in `app/outlets/`
2. **Hostname → outlet routing** in ApplicationController
3. **Single shared layout** — `application.html.erb` uses `Current.outlet.*` for branding
4. **Outlet-aware navbar/footer** — partials reference `Current.outlet` instead of hardcoded strings
5. **Current.outlet** set per-request
6. **Dev toolbar outlet switcher** — dropdown in dev toolbar to switch outlets via session
7. **OutletTestHelper** — test infrastructure for outlet switching

## Outlet Modules

```
app/outlets/
  hosted.rb            # Outlets::Hosted — registration concern + shared behavior
  garrys_list.rb       # GL config
  root_access.rb       # RA config
```

### Outlets::Hosted (registration concern)

Uses the [Beautiful Ruby pattern](https://beautifulruby.com/code/framework-detection):
`include Outlets::Hosted` at the top of each outlet module auto-registers it
and promotes instance methods to module methods via `extend(mod)`.

```ruby
# app/outlets/hosted.rb
module Outlets::Hosted
  @all = []

  def self.all = @all

  def self.included(mod)
    mod.extend(mod)
    @all << mod
  end

  def self.for_host(hostname)
    @all.find { |o| o.host == hostname } || Outlets::GarrysList
  end

  # Shared behavior all hosted outlets get
  def base_url    = "https://#{host}"
  def feature?(f) = features.include?(f.to_s)
end
```

**How it works:**
1. `include Outlets::Hosted` triggers `self.included(mod)`
2. `mod.extend(mod)` adds the module to its own singleton class's ancestors
3. Methods defined *after* the `include` line are still resolved at call time via the ancestor chain
4. `@all << mod` registers the module for host lookup
5. `for_host` scans the 2-element array — no hash, no strings, no `constantize`

### Outlets::GarrysList

```ruby
# app/outlets/garrys_list.rb
module Outlets::GarrysList
  include Outlets::Hosted

  def host           = "garryslist.org"
  def site_name      = "Garry's List"
  def tagline        = "A 501(c)(4) civic engagement organization for the Bay Area and California."
  def twitter_handle = "@garryslist"
  def og_image       = "og-default.png"
  def logo           = "logo.png"
  def logo_dark      = "logo-dark.png"
  def features       = %w[posts x_threads voice chat memberships elections digests comments stripe applications affinity_scoring email_outreach voter_guide article_ideas video_gen]
end
```

### Outlets::RootAccess

```ruby
# app/outlets/root_access.rb
module Outlets::RootAccess
  include Outlets::Hosted

  def host           = "rootaccess.com"
  def site_name      = "Root Access"
  def tagline        = "TBD"
  def twitter_handle = "@rootaccess"
  def og_image       = "og-root-access.png"
  def logo           = "logo-root-access.png"
  def logo_dark      = "logo-root-access-dark.png"
  def features       = %w[posts x_threads voice]
end
```

## Hostname Routing

```ruby
# app/controllers/application_controller.rb
before_action :set_current_outlet

def set_current_outlet
  Current.outlet = Outlets::Hosted.for_host(request.host)
end
```

```ruby
# app/models/current.rb
class Current < ActiveSupport::CurrentAttributes
  attribute :session
  attribute :registration_ip
  attribute :outlet

  delegate :user, to: :session, allow_nil: true
end
```

## Layout Strategy: Single Shared Layout

**Decision:** One `application.html.erb` with `Current.outlet.*` for branding.
No separate RA layout file. DRY — every shared change (PostHog, embeds, CSS) happens in one place.

### Branding replacements in `application.html.erb`:

| Hardcoded value | Replacement |
|----------------|-------------|
| `"Garry's List"` (title, OG, RSS) | `Current.outlet.site_name` |
| `"A 501(c)(4) civic engagement..."` (OG, footer) | `Current.outlet.tagline` |
| `image_url('og-default.png')` | `image_url(Current.outlet.og_image)` |
| `"garryslist.org"` (twitter:domain) | `Current.outlet.host` |
| `"@garryslist"` (twitter:site) | `Current.outlet.twitter_handle` |
| `image_tag "logo-dark.png"` (footer) | `image_tag Current.outlet.logo_dark` |

### Branding replacements in `shared/_navbar.html.erb`:

| Hardcoded value | Replacement |
|----------------|-------------|
| `image_tag "logo.png", alt: "Garry's List"` | `image_tag Current.outlet.logo, alt: Current.outlet.site_name` |

GL-specific nav links are already gated by `FeatureFlag` — works as-is for Phase 1. Phase 3 adds `Current.outlet.feature?` gating.

## Dev Routing

No hostname hacking. Outlet switching in dev uses a **session override via the dev toolbar**.

### Dev toolbar outlet switcher

Same pattern as the existing role switcher dropdown. Add an outlet dropdown next to the DEV badge:

```erb
<%# In shared/_dev_toolbar.html.erb %>
<form action="<%= dev_set_outlet_path %>" method="post" style="display:inline-flex; align-items:center;">
  <%= hidden_field_tag :authenticity_token, form_authenticity_token %>
  <select name="outlet" onchange="this.form.submit()" class="bg-earth-dark text-[11px] font-medium border border-hills/40 rounded px-1 py-0.5 cursor-pointer text-water-light">
    <% Outlets::Hosted.all.each do |o| %>
      <option value="<%= o.name.demodulize %>" <%= Current.outlet == o ? 'selected' : '' %>>
        <%= o.site_name %>
      </option>
    <% end %>
  </select>
</form>
```

### Dev route

```ruby
# config/routes.rb (inside dev-only block)
post "dev/set_outlet", to: "dev#set_outlet"
```

```ruby
# app/controllers/dev_controller.rb
def set_outlet
  session[:dev_outlet] = params[:outlet]
  redirect_back fallback_location: root_path
end
```

### Controller priority

Session override takes priority over hostname in dev:

```ruby
def set_current_outlet
  if Rails.env.development? && session[:dev_outlet].present?
    Current.outlet = "Outlets::#{session[:dev_outlet]}".constantize
  else
    Current.outlet = Outlets::Hosted.for_host(request.host)
  end
end
```

Production always uses hostname. Dev defaults to GL (fallback) until you pick an outlet from the toolbar.

## Test Infrastructure

### OutletTestHelper

```ruby
# test/test_helpers/outlet_test_helper.rb
module OutletTestHelper
  def setup
    super
    Current.outlet = Outlets::GarrysList
  end

  def with_outlet(outlet)
    old = Current.outlet
    Current.outlet = outlet
    yield
  ensure
    Current.outlet = old
  end
end
```

```ruby
# test/test_helper.rb
require_relative "test_helpers/outlet_test_helper"

class ActiveSupport::TestCase
  include OutletTestHelper
end
```

- **Default:** Every test runs as GL. Existing tests don't break.
- **Explicit swap:** `with_outlet(Outlets::RootAccess) { ... }` for RA-specific assertions.
- **Future:** This helper is the seed of a larger test plan module that wires outlet + newsroom + features + roles into a coherent test context (Phase 2+).

### Test specs

| Codepath | Test type | What to assert |
|----------|-----------|---------------|
| `Outlets::Hosted.for_host("garryslist.org")` | Unit | Returns `Outlets::GarrysList` |
| `Outlets::Hosted.for_host("rootaccess.com")` | Unit | Returns `Outlets::RootAccess` |
| `Outlets::Hosted.for_host("unknown.com")` | Unit | Returns `Outlets::GarrysList` (fallback) |
| `Outlets::Hosted.all` | Unit | Contains both outlets |
| `Outlets::GarrysList.host` | Unit | Module methods callable (extend worked) |
| `Outlets::GarrysList.feature?(:chat)` | Unit | true |
| `Outlets::RootAccess.feature?(:chat)` | Unit | false |
| `Outlets::GarrysList.base_url` | Unit | `"https://garryslist.org"` |
| `set_current_outlet` (GL host) | Integration | `Current.outlet == Outlets::GarrysList` |
| `set_current_outlet` (RA host) | Integration | `Current.outlet == Outlets::RootAccess` |
| Layout with GL outlet | Integration | Page title contains "Garry's List" |
| Layout with RA outlet | Integration | Page title contains "Root Access" |
| `with_outlet` helper | Unit | Swaps and restores correctly |

## Edge Cases

| Case | Behavior |
|------|----------|
| Unknown hostname | Falls back to GL via `for_host` fallback |
| Staging (`garryslist-staging.fly.dev`) | Falls back to GL |
| `Current.outlet` nil in tests | Prevented by `OutletTestHelper` setup |
| Malformed request (nil host) | `find` returns nil, fallback to GL |

## Files to Create

| File | What |
|------|------|
| `app/outlets/hosted.rb` | Registration concern + shared behavior |
| `app/outlets/garrys_list.rb` | GL outlet config |
| `app/outlets/root_access.rb` | RA outlet config |
| `test/test_helpers/outlet_test_helper.rb` | Test helper with `with_outlet` |
| `test/models/outlets_test.rb` | Unit tests for outlet modules |
| `test/integration/outlet_routing_test.rb` | Integration tests for hostname → outlet → branding |

## Files to Modify

| File | Change |
|------|--------|
| `app/models/current.rb` | Add `outlet` attribute |
| `app/controllers/application_controller.rb` | Add `set_current_outlet` before_action (with dev session override) |
| `app/controllers/dev_controller.rb` | Add `set_outlet` action |
| `config/routes.rb` | Add `dev/set_outlet` route |
| `app/views/layouts/application.html.erb` | Replace hardcoded GL branding with `Current.outlet.*` |
| `app/views/shared/_navbar.html.erb` | Replace hardcoded logo with `Current.outlet.logo` |
| `app/views/shared/_dev_toolbar.html.erb` | Add outlet switcher dropdown |
| `test/test_helper.rb` | Include `OutletTestHelper` |

## Open Questions

- [ ] RA logo/color assets — need design assets before the layout renders RA correctly
- [ ] PostHog: shared project with newsroom property, or separate project per outlet?
- [ ] RA tagline copy
- [ ] Dev routing: hardcode `rootaccess.localhost` in `for_host`, or `dev_hosts` method?

## Decisions Made

| Decision | Rationale |
|----------|-----------|
| Single shared layout (not two files) | DRY — 180 lines of shared boilerplate. Outlet-specific branding via `Current.outlet.*`. |
| `Outlets::Hosted` concern with `included` hook | Self-registering modules. `extend(mod)` promotes methods. [Beautiful Ruby pattern](https://beautifulruby.com/code/framework-detection). |
| `include Outlets::Hosted` at top of module | `extend(mod)` sets up ancestor chain; methods defined after are resolved at call time. |
| `@all` array, not hash | 2 outlets. `find` on 2 elements. No premature optimization. |
| `OutletTestHelper` with `with_outlet` block | GL default in setup. Explicit swap for RA tests. No ENV vars. Seed for future test plan modules that wire outlet + newsroom + features. |
| Modules, not classes | Outlets are stateless config. No instances, no state to encapsulate. Convert to classes only when state is needed. |
