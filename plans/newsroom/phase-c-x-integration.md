---
status: planned
branch: bradgessler/newsroom/phase-c
depends_on: bradgessler/newsroom/phase-b
---

# Phase C: X/Twitter Integration

**Goal:** Authors connect their X accounts, choose which newsrooms get their tweets, content flows in automatically.
**Effort:** ~2.5 hours CC. 3 migrations.

## Design Decisions

- **XAccount is global, follows are per-newsroom** — one row per `@handle` in `x_accounts`, a `newsroom_x_accounts` join table tracks who follows whom. Two newsrooms following the same handle share one XAccount record. (Decided 2026-04-08.)
- **Bundles are shared raw material, not copied per newsroom** — one thread ingestion produces ONE `ContentBundle`. Every newsroom following that XAccount sees the same bundle in their scan results. Editorial decisions (which bundles become posts, how they're classified into channels, which stories they belong to) are what get tenant-scoped — not the raw material.
- **Author chooses newsrooms** — explicit pick, not auto-assign. After connecting X via OAuth, author sees checkboxes for their newsrooms (nothing pre-selected). Each checkbox is a `newsroom_x_accounts` row.
- **Connect anywhere** — X OAuth UI in BOTH `/account` settings AND `/newsrooms/:slug`.

## What ships

### C1. X Accounts + newsroom_x_accounts join
`Newsrooms::XAccountsController` at `/newsrooms/:slug/x_accounts`.

- Migration: `create_newsroom_x_accounts` join (`newsroom_id`, `x_account_id`, unique index on pair)
- Model: `NewsroomXAccount` with `belongs_to :newsroom, :x_account`. `Newsroom has_many :x_accounts, through:`. `XAccount has_many :newsrooms, through:`.
- Backfill: every existing `XAccount` gets a join row to Garry's List (since today's single-tenant state implies GL follows everything).
- Newsroom-scoped view lists only X accounts this newsroom follows. Adding a handle: `XAccount.find_or_create_by(username:)` + `NewsroomXAccount.find_or_create_by(...)`. Removing: destroys the join row only, never the XAccount.
- `/account` settings: "Connected Accounts → Newsroom Assignment" section.

### C2. Scan/feed scoping via the join
No ingestion fan-out. Ingestion runs exactly once per XAccount globally. The newsroom-scoped feed query becomes:

```ruby
ContentBundle
  .joins(ingesting_x_account: :newsroom_x_accounts)
  .where(newsroom_x_accounts: { newsroom_id: current_newsroom.id })
```

Media, sources, and everything downstream of a bundle inherits scope through this same join.

### C2b. Drop `content_bundles.newsroom_id` (follow-up to PR #700)
The column added in PR #700 is dead weight under this model. Migration to remove:

- `remove_column :content_bundles, :newsroom_id` (also removes the backfill callback on `ContentBundle`)
- Audit all `.where(newsroom_id:)` call sites on `ContentBundle` and rewrite them to join through `ingesting_x_account → newsroom_x_accounts`
- Leave `stories.newsroom_id` and `channels.newsroom_id` alone — those ARE tenant-owned (channels can be renamed per-newsroom, stories are editorial decisions)

### C3. X Threads + newsroom_id FK
`Desk::XThreadsController` at `/newsroom/x_threads`. Decompose into sub-resources.

- Migration: `add_column :x_threads, :newsroom_id` + backfill + NOT NULL + index
- Thread Designer stays in React (redirect to /admin like posts do)

### C4. Onboarding Wizard
Guided setup for new newsroom members on first visit to `/newsroom`:

1. "Welcome to [Newsroom Name]!" — brief explanation
2. "Connect your X account" — OAuth button (skippable)
3. "Which newsrooms should get your tweets?" — checkbox list
4. "You're all set!" — redirect to /newsroom/posts

- Migration: `add_column :newsroom_memberships, :onboarded_at, :datetime`

## Result

After Phase C ships: the full editorial pipeline works end-to-end. Authors connect Twitter, choose newsrooms, tweets flow in, posts generate automatically, editors review and publish. Each newsroom owns its content independently.

## Future (beyond Phase C)

- Self-service X sign-in (OAuth → pick newsrooms) — builds on `x_account_newsrooms` join table
- Turbo-native post editor — replace the React editor at /admin/posts/:id/edit
- Rich editorial dashboard — pipeline status, activity feed, bookmarks
- BundleMergeGroup UI in /newsroom — dedup review for newsrooms with volume
