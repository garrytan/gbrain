# Multi-Tenancy Master Plan

**Issue:** [#451](https://github.com/Garry-s-List/garryslist/issues/451)
**Last updated:** 2026-03-13

## What We're Building

Two products sharing one codebase and one database:
- **Garry's List (GL):** Full civic engagement platform — everything it has today
- **Root Access (RA):** Same core content pipeline initially (contributor signup, X hookup, voice extraction, story generation), different branding, will diverge over time

**Priority:** Nail the first two tenants. Don't get lofty. Ship Phase 1, prove it works, grow from there.

## Core Concepts

### Outlet (Ruby module, `app/outlets/`)
Config and presentation layer. Stateless modules that define how a product presents itself: hostname, site name, branding, feature list. No DB state, no instances — modules with `extend self` via the `Outlets::Hosted` concern.

```
app/outlets/
  hosted.rb            # Registration concern + shared behavior
  garrys_list.rb       # GL config
  root_access.rb       # RA config
```

Each outlet `include Outlets::Hosted` at the top. The `included` hook calls `mod.extend(mod)` (promoting instance methods to module methods) and registers the module in `@all` for host lookup. Methods defined after the include are resolved at call time via the ancestor chain. [Pattern reference](https://beautifulruby.com/code/framework-detection).

### Newsroom (DB model, `newsrooms` table) — Phase 2
Data and authorization layer. Owns content (posts, voices, X accounts). Has an `outlet` column that points to the Ruby module constant. Row-level scoping via `newsroom_id` FK on content tables.

### Current.outlet / Current.newsroom
Set per-request from hostname. `Current.outlet` = the module (config). `Current.newsroom` = the DB record (data scoping, Phase 2). Background jobs resolve outlet via `post.newsroom.outlet_module`.

## Architecture Diagram

### Phase 1 (what ships now):
```
  Request (hostname)
       │
       ▼
  Outlets::Hosted.for_host(hostname)   ← scan 2-element array
       │
       ▼
  Current.outlet = Outlets::GarrysList  ← module (pure config)
       │
       ├──► Layout branding: Current.outlet.site_name, .logo, etc.
       └──► Feature check: Current.outlet.feature?(:chat)
```

### Phase 2 (adds data layer):
```
  Current.outlet (from Phase 1)
       │
       ▼
  Newsroom.find_by!(outlet: "GarrysList")  ← 1 query, 2-row table
       │
       ▼
  Current.newsroom = #<Newsroom>
       │
       └──► Content scoping: Post.for_current_newsroom
```

### Background jobs (Phase 2, no request):
```
  post.newsroom              ← FK, already loaded
       │
       ▼
  newsroom.outlet_module     ← "Outlets::#{outlet}".constantize
       │
       ▼
  Outlets::GarrysList.host   ← pure config
```

## GL-Specific Features

GL has a ton of feature surface that RA doesn't need: chat, memberships, elections, digests, comments, Stripe, applicant outreach, voter guide, affinity scoring, video gen, etc.

These features **don't move**. They stay in `app/` exactly where they are. The outlet's feature list determines which are accessible:
- GL outlet lists all features → all controllers work
- RA outlet lists `[posts, x_threads, voice]` → everything else returns 404 via `require_feature!` (Phase 3)

If RA later wants its own version of a GL feature (e.g., RA digests with different templates):
1. Add `digests` to RA's feature list
2. Add RA-specific views/partials (outlet-aware view resolution)
3. Service-level newsroom awareness where needed

This is future work driven by RA's actual needs, not upfront architecture.

## What Does NOT Change

- All existing GL code stays in `app/` — zero disruption to GL velocity
- User auth: single identity across newsrooms
- Database: single PostgreSQL, row-level scoping
- RAG pipeline: shared
- Background jobs: shared Solid Queue

## Phase Overview

| Phase | What | Status |
|-------|------|--------|
| [Phase 1](phase-1-outlets-and-layouts.md) | Outlet modules + shared layout | **Shipped** |
| [Phase 2](phase-2-outlet-views.md) | RA views — dark magazine UI | Ready to build |
| Phase 2b | View data interface — boundary between outlets and app models | Directional — implementation TBD (presenters, Liquid, or other) |
| [Phase 2c](phase-2-newsroom-model.md) | Newsroom model + content scoping | Directional — when RA creates content |
| [Phase 3](phase-3-feature-gates.md) | Feature gates + newsroom roles | Directional — build when RA has a team |
| [Phase 4](phase-4-system-admin.md) | System admin refactor | Directional — build when needed |

Each phase is independently shippable. Phases 2-4 are directional plans that will get eng-reviewed when implementation is close. Don't build Phases 3-4 before there are people to manage or features to gate.

### Two Admin Levels (Phase 3-4)
- **System admin:** Manages all newsrooms, outlets, platform config. Cross-newsroom visibility. (What the current `/admin` becomes.)
- **Newsroom admin:** Editors, authors, contributors scoped to one newsroom. Manages content, X threads, voices, pipeline for their newsroom only.

## Decision Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-03-13 | Outlet = module (not engine) | Engines are premature — RA doesn't need separate routes/controllers. Modules with `include Outlets::Hosted` are sufficient for config. |
| 2026-03-13 | Outlet = pure config, no DB state | Stateless modules. No instances. Convert to classes only when state needs encapsulating. Controller sets Current per-request, jobs resolve via FK. |
| 2026-03-13 | `Outlets::Hosted` concern with `included` hook | Self-registering modules via `mod.extend(mod)` + `@all << mod`. [Beautiful Ruby pattern](https://beautifulruby.com/code/framework-detection). |
| 2026-03-13 | Single shared layout (not two files) | DRY — 180 lines of shared boilerplate. `Current.outlet.*` for branding differences. No separate RA layout. |
| 2026-03-13 | `OutletTestHelper` with `with_outlet` block | GL default in test setup. Explicit block swap for RA tests. No ENV vars. Seed for future test plan modules. |
| 2026-03-13 | Newsroom.outlet column binds DB → Ruby | String column on newsroom record maps to module constant via `constantize`. Single source of truth for binding. (Phase 2) |
| 2026-03-13 | No JSONB settings bag | Feature list and config live on the outlet module as real Ruby methods. Type-safe, IDE-navigable, testable. |
| 2026-03-13 | AppConstants.site_* → outlet methods | Per-tenant config (host, base_url, reply_domain, short_url_host) moves from global YAML bag to outlet modules. AppConstants keeps truly global config. (Phase 2) |
| 2026-03-13 | Phases 3-4 are directional, not eng-reviewed | Don't build role systems or admin refactors before there are users to put in them. Ship Phase 1, prove it, grow. |
| 2026-03-13 | Views-first implementation order | Prove presentation layer works before adding data scoping. Validates the outlet architecture with real pages. |
| 2026-03-14 | Need a data interface between outlets and app models | ERB lets globals bleed into outlet views — no boundary enforcement. Need some kind of explicit interface so outlet views only access what they're given. Implementation TBD: presenters, Liquid, view models, or something else. Problem is clear, solution is not. |
