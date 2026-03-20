# Multi-Tenancy Overview

**Issue:** [#451](https://github.com/Garry-s-List/garryslist/issues/451)
**Last updated:** 2026-03-17

## Goal

Run Garry's List and YC Root Access on one Rails cluster, one PostgreSQL database, one deploy.

Two distinct products — different hostnames, branding, content, feature sets, editorial teams — sharing infrastructure and codebase. A single Fly.io cluster serves both. Content is separated by newsroom. Users can belong to both (like GitHub orgs), with different roles in each.

### When all phases ship:

```
                    garryslist.org              rootaccess.com
                         │                           │
                         ▼                           ▼
                 ┌───────────────┐           ┌───────────────┐
                 │ Outlets::     │           │ Outlets::     │
                 │ GarrysList    │           │ RootAccess    │
                 │               │           │               │
                 │ Civic engage- │           │ YC/startup    │
                 │ ment platform │           │ content       │
                 │               │           │               │
                 │ Features:     │           │ Features:     │
                 │ posts, chat,  │           │ posts,        │
                 │ memberships,  │           │ x_threads,    │
                 │ elections,    │           │ voice         │
                 │ digests, ...  │           │               │
                 └───────┬───────┘           └───────┬───────┘
                         │                           │
                         ▼                           ▼
                 ┌───────────────┐           ┌───────────────┐
                 │ Newsroom: GL  │           │ Newsroom: RA  │
                 │ owns: posts,  │           │ owns: posts,  │
                 │ stories,      │           │ stories,      │
                 │ channels, ... │           │ channels, ... │
                 └───────┬───────┘           └───────┬───────┘
                         │                           │
                         └───────────┬───────────────┘
                                     │
                              ┌──────┴──────┐
                              │  Shared:    │
                              │  1 Fly      │
                              │  cluster    │
                              │  1 Postgres │
                              │  1 deploy   │
                              │  1 codebase │
                              └─────────────┘
```

### What each product gets:

| | Garry's List | Root Access |
|---|---|---|
| Hostname | garryslist.org | rootaccess.com |
| Content | Civic engagement, CA politics | YC/startup ecosystem |
| Features | Full platform (chat, memberships, elections, digests, ...) | Posts, X threads, voice (grows over time) |
| Editorial team | GL editors + admins | ~30 RA writers with limited permissions |
| Admin panel | Full admin, all features | Same admin, scoped to RA content + features |
| Branding | Muted patriotic, warm earth tones | Dark magazine aesthetic (Wired-style) |
| Users | Can also be in RA | Can also be in GL |

## Architecture

```
Request (hostname)
     │
     ▼
Outlets::Hosted.for_host(hostname)     ← Phase 1: stateless config module
     │
     ▼
Current.outlet = Outlets::GarrysList   ← branding, features, colors
     │
     ▼
Current.newsroom = Newsroom.find_by!   ← Phase 2: DB record, owns content
     │
     ├──► AdminSession                  ← Phase 2: session/cookie state
     ├──► Authorization                 ← Phase 3: role checks + scoping
     └──► Content scoping               ← Phase 4: newsroom_id on all content
```

## Phases = Deploy Boundaries

Each phase is a deployable unit. The mega PR on `bradgessler/features-and-roles`
contains Phases 1-3. Phase 4 is future work (one PR per page).

**Deploy order matters.** Each phase depends on the previous one. The commits
on the branch should be split into separate deploys along these boundaries
to derisk the rollout.

| Phase | What | Status | Deploy Risk |
|-------|------|--------|-------------|
| [Phase 1](phase-1-multiple-frontends.md) | Outlet modules, hostname routing, RA views, theming | Ready to deploy | Fly proxy headers, CSS conflicts, view resolution |
| [Phase 2](phase-2-newsroom-and-admin.md) | Newsroom model, newsroom_id on posts, admin switcher, AdminSession | Ready to deploy | Posts migration, admin access gate, session state |
| [Phase 3](phase-3-authorization.md) | NewsroomMembership, BaseAuthorization, PostsAuthorization, Authorizable | Ready to deploy | Access control changes, role enforcement |
| [Phase 4](phase-4-newsroom-scoping.md) | Page-by-page newsroom scoping (content FKs + people filtering) | Planned | Per-resource migrations, security regressions |
| — | [Deploy checklist](deploy-checklist.md) | Running SRE checklist | — |

## Deploy Strategy

Phases 1-3 ship as one mega PR on `bradgessler/features-and-roles` (~40 commits).
Single deploy to staging, verified in phase order. Single deploy to prod.

```
Staging verification (in order):
  Phase 1 ─ both hostnames resolve, RA views render, GL unchanged
  Phase 2 ─ posts migration ran, admin switcher works, newsroom scoping correct
  Phase 3 ─ newsroom members can access admin, role checks enforced, system admin unchanged

Prod deploy:
  └─ One deploy after staging is fully verified
  └─ Rollback: revert entire PR (migrations are additive, safe to roll back)
```

Phase 4 (newsroom scoping) ships separately — one PR per admin page, after the mega PR lands.

## Core Concepts

### Outlet (Ruby module, `app/outlets/`)
Config and presentation layer. Stateless modules: hostname, site name, branding, feature list, colors.
`Dir.glob` discovery, `for_host` lookup, fallback to GL.

### Newsroom (DB model, `newsrooms` table)
Data layer. Owns content (posts, and eventually stories/channels/etc). `outlet_module` column
binds to the Ruby module. Row-level scoping via `newsroom_id` FK on content tables.

### Authorization (Ruby classes, `app/authorizations/`)
Each subclass answers: **enabled?** (feature gate), **action?** (role check), **scope** (record filter).
System admins bypass role checks. ~3-14 lines per class.

### AdminSession (plain Ruby class, `app/models/`)
Owns session/cookie state for admin newsroom selection. Does NOT write to Current.
Resolves newsroom from session, validates against user's accessible newsrooms, falls back.

### Current.outlet / Current.newsroom
Set per-request. `Current.outlet` = module (config). `Current.newsroom` = DB record (scoping).
Admin panel overrides newsroom via AdminSession. Background jobs resolve via FK chain.

## GL-Specific Features

GL features (chat, memberships, elections, digests, etc.) stay in `app/` exactly where they are.
The outlet's `features` array controls visibility:
- GL: all features enabled
- RA: `[posts, x_threads, voice]`
- `newsroom_feature?` helper gates sidebar nav links
- Authorization `enabled?` checks the same list (Phase 3+)

## What Does NOT Change

- All existing GL code stays in `app/` — zero disruption to GL velocity
- User auth: single identity across newsrooms
- Database: single PostgreSQL, row-level scoping
- RAG pipeline: shared
- Background jobs: shared Solid Queue

## Decision Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-03-13 | Outlet = module (not engine) | Engines premature — modules with `include Outlets::Hosted` sufficient for config. |
| 2026-03-13 | Outlet = pure config, no DB state | Stateless modules. Controller sets Current per-request, jobs resolve via FK. |
| 2026-03-13 | `Outlets::Hosted` with `extend(mod)` hook | Self-registering modules. [Beautiful Ruby pattern](https://beautifulruby.com/code/framework-detection). |
| 2026-03-13 | Single shared GL layout + separate RA layout | Products look fundamentally different. Shared layout = conditionals everywhere. |
| 2026-03-13 | `OutletTestHelper` with `with_outlet` block | GL default. Explicit swap for RA. No ENV vars. |
| 2026-03-13 | No JSONB settings bag | Feature list on outlet module as real Ruby methods. Type-safe, testable. |
| 2026-03-17 | Dir.glob discovery (not `@all` array) | Simpler, no registration step, no load order issues. |
| 2026-03-17 | `outlet_module` column (not `outlet`) | Clearer name, maps to `Outlets::GarrysList.outlet_key`. |
| 2026-03-17 | `find_by!` (strict) for Current.newsroom | Fail loud on config drift. Better than silent nil. |
| 2026-03-17 | AdminSession extracted as plain class | Testable without controllers. Reusable in chat tools, jobs. |
| 2026-03-17 | Authorization = feature gate + role check + scope | One class answers all three. No separate systems. |
| 2026-03-17 | Plain Ruby auth classes, no gem/DSL | ~14 lines per class. No magic. |
| 2026-03-17 | Role hierarchy: owner > editor > author > contributor | Matches RA team structure. Additive permissions via `role_at_least?`. |
| 2026-03-17 | Users belong to multiple newsrooms (like GitHub orgs) | NewsroomMembership join table. Different roles per newsroom. |
| 2026-03-17 | Phase 4: direct FK on content tables (not inherited) | Simple, fast queries, clear ownership. One newsroom per record. |
| 2026-03-17 | Phase 4: hard gate on people (not soft filter) | Non-system-admins only see their newsroom's users. No global browsing. |
| 2026-03-17 | Phase 4: one PR per page | Easy to review, revert, bisect. Each ships independently. |
