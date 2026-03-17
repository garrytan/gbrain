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
Data and authorization layer. Owns content (posts). Has an `outlet` column that points to the Ruby module constant. Row-level scoping via `newsroom_id` FK on content tables. Note: X accounts, writing voices, and similar resources belong to **users**, not newsrooms — newsrooms subscribe to user resources via join tables.

### Authorization (Ruby classes, `app/authorizations/`) — Phase 4
The spine of multi-tenancy. Authorization objects unify three concerns in one class: **feature gates** (is this capability on for this newsroom?), **role checks** (can this user do this action?), and **scoping** (which records come back?). Each authorization is ~14 lines of plain Ruby — no gem, no DSL.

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

These features **don't move**. They stay in `app/` exactly where they are. Authorization objects (Phase 4) control access:
- Each authorization class checks `feature_enabled?(:name)` against the outlet's feature list
- GL outlet lists all features → all authorizations return `enabled? = true`
- RA outlet lists `[posts, x_threads, voice]` → other authorizations return `enabled? = false`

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
| [Phase 1.5](phase-2-outlet-views.md) | RA views — dark magazine UI + GL contrast overrides | **Shipped** |
| [Phase 2](phase-2-newsroom-model.md) | Newsroom model + newsroom_id on posts + admin newsroom switcher | **Shipped** |
| Phase 3 | View data interface — boundary between outlets and app models | Directional — TBD |
| [Phase 4](phase-4-features-and-roles.md) | Authorization layer (roles + feature gates + scoping) | **In progress** — core built, wiring remaining controllers |

Phases 1–2 shipped. Phase 4 core is built (NewsroomMembership, BaseAuthorization, PostsAuthorization, Authorizable concern, PostsController wired). Remaining: wire other admin controllers, BaseController access gate, membership management UI. Phase 3 (view data interface) is independent.

### Archived plans
- [phase-3-feature-gates.md](phase-3-feature-gates.md) — superseded by Phase 4
- [phase-4-system-admin.md](phase-4-system-admin.md) — superseded by Phase 4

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
| 2026-03-17 | Authorization is the spine, not a bolt-on | "Features" and "roles" and "scopes" are all authorization. One class answers all three: `enabled?` (feature gate), `create?`/`update?`/`destroy?` (role check), `scope` (record filtering). No Superfeature gem — plain Ruby classes in `app/authorizations/`. |
| 2026-03-17 | Resources are user-owned, not newsroom-owned | X accounts, writing voices, and similar resources belong to users. Newsrooms subscribe to user resources. Only `posts` truly needs `newsroom_id`. This means authorization for these resources checks user ownership, not newsroom FK. |
| 2026-03-17 | RA team structure drives role design | RA will have ~30 writers with limited permissions (create posts, connect X feeds). Four-level hierarchy: owner > editor > author > contributor. System admin (`user.admin?`) remains orthogonal. |
| 2026-03-17 | No separate newsroom admin routes | Single `/admin` namespace works for both system admins and newsroom members. Authorization objects handle what each user can see/do. No `/newsroom` route namespace needed. |
