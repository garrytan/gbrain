# Newsroom Sources

## Context

Newsrooms (Garry's List, Root Access) need to configure where their content pipeline pulls from. Today X accounts, news scan channels, and civic meeting imports are global / admin-only and code-configured. This puts ingestion control in newsroom admins' hands, organized under `/newsrooms/:slug/sources`.

**Source types in V1:**
- **X accounts** — per-newsroom list of X handles to follow, via join table (shared pool, deduped API)
- **Civic meetings** — Garry's List only; tab hidden for other newsrooms (read-only view in V1)

**Out of scope (V1):**
- **News outlets** — the concept doesn't cleanly exist in the code today (`news_scan_service` is query-per-`Channel`, not domain-monitoring). Defer until we know what we actually want ("add cnn.com" vs "add a topic query"). Don't shoehorn it into `Channel`.
- Review-before-post workflow for X ("this post is drafted, want to post?")
- Refactoring `Channel` or other existing models. This build stays additive: one new table (`newsroom_x_accounts`), one new model, routes + controllers + views. `/admin` and everything else keep working untouched.

## Stack constraints (non-negotiable)

- **Hotwire/Turbo/Stimulus only.** No React, no esbuild, no JS frameworks.
- **Sub-resources / nested routes** following the existing newsroom pattern (e.g. `/newsrooms/:slug/channels`, `/newsrooms/:slug/team`). Sources and its tabs are sub-resources of `:newsroom`.
- **Standard Rails MVC** — controllers + ERB partials + Stimulus controllers only when interactivity demands it. Forms are `form_with` POST/PATCH/DELETE, not fetch().
- **Turbo Frames for tabs**, Turbo Streams for add/remove rows. No SPA-style state.
- Match the conventions in `app/controllers/newsrooms/channels_controller.rb` and `app/views/newsrooms/channels/` — copy that shape, don't invent a new one.

## Plan

### 1. Scope X accounts and news channels to newsroom

**X accounts: many-to-many via join table.** One `XAccount` per real Twitter handle (dedupes API cost — @paulg is fetched once regardless of how many newsrooms track him). Join table `newsroom_x_accounts` tracks which newsrooms care about which handle.

- Migration: `create_table :newsroom_x_accounts` with `newsroom_id`, `x_account_id`, `active` (bool, default true), timestamps. Unique index on `[newsroom_id, x_account_id]`. Composite index on `[newsroom_id, active]` for the scoped UI query.
- Backfill: for each existing active `XAccount`, create a `NewsroomXAccount` row linking to Garry's List. Wrap in `where.not(id: NewsroomXAccount.select(:x_account_id))` so re-running the migration is a no-op. Test by running migration twice in a fresh DB.
- Fetcher: `XPostFetchService` iterates `XAccount.where(id: NewsroomXAccount.active.select(:x_account_id)).distinct` — a handle gets fetched iff at least one newsroom still tracks it. Removing the last join row stops the fetch. No duplicate API calls.
- Admin adding an existing handle: `NewsroomXAccount.find_or_create_by(newsroom:, x_account: XAccount.find_or_create_by(username:))`. No surprise: the XAccount stays, a join row is added. The "⚠️ also tracked by Root Access" notice becomes informational ("shared — no extra cost") instead of a cost warning.
**News outlets: deferred from V1.** See "Out of scope" above.

### 2. Newsrooms::SourcesController + subcontrollers
Files:
- `app/controllers/newsrooms/sources_controller.rb` — `show` action (singular resource; redirects to first available tab) + shared `permit roles: [:admin]`
- `app/controllers/newsrooms/sources/x_controller.rb` — index/create/destroy for XAccounts scoped to `@newsroom`
- `app/controllers/newsrooms/sources/civic_meetings_controller.rb` — index only; `before_action` raises unless `Current.newsroom.outlet.civic_meetings_enabled?`. Push the policy onto the outlet module (add the predicate) instead of string-comparing module names — domain language over system mechanism.

All inherit from `Newsrooms::BaseController` (picks up `set_newsroom_from_slug` + role check).

### 3. Routes
```ruby
# config/routes.rb, inside the newsrooms namespace block
resource :sources, only: :show, controller: "sources" do
  resources :x, only: [:index, :create, :destroy], controller: "sources/x"
  resources :civic_meetings, only: :index, controller: "sources/civic_meetings"
end
```

### 4. Views
- `app/views/newsrooms/sources/show.html.erb` — tabs nav (X / Civic Meetings — last tab hidden unless `Current.newsroom.outlet.civic_meetings_enabled?`)
- `app/views/newsrooms/sources/x/index.html.erb` — list of XAccount handles the newsroom tracks (via joins) + add form (username input) + remove button per row
- `app/views/newsrooms/sources/civic_meetings/index.html.erb` — read-only list of current meeting sources

Add "Sources" nav entry in `app/views/layouts/newsrooms.html.erb` between Channels and Team (lines ~121-123). Hotwire/Turbo only — no React.

### 5. X OAuth for user accounts
Routes `auth/x` / `auth/x/callback` / `auth/x/org` already exist in `config/routes.rb`. **Step 0 of implementation:** verify `SocialAuthController#x_callback` (or equivalent) actually exists and works. If it doesn't, that's a separate PR — building the OAuth callback is bigger than this Sources feature and shouldn't be smuggled in. Reference: `SocialConnection#refresh_x_token!` for token handling patterns.

UI: add a "Connected accounts" section on the existing user account page (`app/views/accounts/...` or wherever account settings live) with a "Connect X" button that starts `/auth/x`. List active `SocialConnection.personal.x` for the current user with a "Disconnect" action (sets `disconnected_at`).

**Newsroom posting grants: SKIPPED for V1.** `XThreadPostingService` already posts via `posted_by.social_connections.active.personal.x.first` — the user IS the permission boundary today. When we want finer grants ("let this newsroom post on my behalf without me initiating"), revisit with a `social_connection_newsroom_grants` join.

### 6. Tests
- Controller tests for each Sources subcontroller: auth (non-admin denied, non-member denied), scoping (GL admin can't see Root Access sources), CRUD happy path, civic_meetings raises/404s for non-GL newsrooms.
- Follow the auth test patterns in `docs/SECURITY.md` — every controller action needs an auth test.
- Integration test: add X handle → XAccount row created with correct newsroom_id → admin sees it on next page load.
- **Edge case (CRITICAL):** Admin adds a handle already tracked by their own newsroom — `NewsroomXAccount.find_or_create_by` is idempotent, no duplicate join. Unique index `[newsroom_id, x_account_id]` enforces at DB level.
- **Edge case:** Admin adds a handle already tracked by another newsroom — single `XAccount` row reused, new `NewsroomXAccount` join created, UI shows "✓ @paulg is also tracked by Root Access — shared pool, no extra API cost."
- **Edge case:** Last newsroom removes a handle — join row deleted, fetcher stops pulling it on next iteration. Test: create 2 joins → destroy 1 → fetcher still pulls → destroy 2nd → fetcher skips.
- **Edge case:** Cross-newsroom removal attempt — DELETE to `/newsrooms/garrys-list/sources/x/:id` where the `NewsroomXAccount` belongs to root-access must 404 (not 403, not silent leak).
- **Migration test:** Run migration twice in a fresh DB, assert no duplicate backfills. Belongs in `test/migrations/` if the project has that dir, otherwise inline assertion in a model test.
- **Soft signal in UI (not a test, a feature):** When admin adds a handle already tracked by another newsroom, show info notice "✓ @paulg is also tracked by Root Access — shared pool, no extra API cost". The fetcher dedupes via `XAccount.where(id: NewsroomXAccount.active.select(:x_account_id)).distinct`, so one handle = one API call regardless of how many newsrooms track it. Non-blocking. Costs ~5 min to implement.

## Critical files
- New: `app/controllers/newsrooms/sources_controller.rb`, `app/controllers/newsrooms/sources/{x,civic_meetings}_controller.rb`, `app/views/newsrooms/sources/**`
- New migration: `db/migrate/YYYYMMDDHHMMSS_create_newsroom_x_accounts.rb`
- New model: `app/models/newsroom_x_account.rb` (`belongs_to :newsroom`, `belongs_to :x_account`, scope `:active`)
- Modified: `config/routes.rb`, `app/views/layouts/newsrooms.html.erb`, `app/models/x_account.rb` (`has_many :newsroom_x_accounts`, `has_many :newsrooms, through: :newsroom_x_accounts`), `app/models/newsroom.rb` (`has_many :newsroom_x_accounts`, `has_many :x_accounts, through: :newsroom_x_accounts`), `app/services/x_post_fetch_service.rb` (scope fetch to joined XAccounts)
- Reused as-is: `Newsroom`, `NewsroomMembership`, `Newsrooms::BaseController`, `SocialConnection`, `XThreadPostingService`, `Channel`

## Verification
1. Sign in as Garry's List admin → `/newsrooms/garrys-list/sources` → see two tabs (X, Civic Meetings).
2. Add an X handle (e.g. `paulg`) → appears in list → `NewsroomXAccount.where(newsroom: gl, x_account: XAccount.find_by(username: "paulg")).exists?` → true. If XAccount for `paulg` already existed, it is reused (no dup row).
3. Sign in as Root Access admin → same URL for root-access → one tab only (X — Civic Meetings hidden).
4. Non-admin member of a newsroom → 403 on all Sources routes.
5. Admin of GL cannot access `/newsrooms/root-access/sources/x` (scoping).
6. Connect X via user account page → `/auth/x` → callback → `SocialConnection.personal.x` row created → appears as "Connected" on account page. Disconnect → `disconnected_at` set.
7. Run `bin/test-lane` + `bin/e2e` in CI (not locally — see CLAUDE.md feedback).

## Implementation note
Do this work in a **git worktree** (not the main checkout). Use Conductor or `git worktree add` off `main`. Branch name: `bradgessler/newsroom-sources`.

## Scope / completeness
- **Lake (boilable):** X sources CRUD (via join table) + civic read-only tab + nav + auth tests. ~1 PR. Additive only — no changes to existing models' schemas, `/admin` untouched.
- **Ocean (deferred):** News Outlets (domain monitoring or query-based — concept undecided), newsroom posting grants, review-before-post workflow, XAccount detail page showing tweets + consuming newsrooms.
