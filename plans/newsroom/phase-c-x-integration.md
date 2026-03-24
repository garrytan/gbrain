---
status: planned
branch: bradgessler/newsroom/phase-c
depends_on: bradgessler/newsroom/phase-b
---

# Phase C: X/Twitter Integration

**Goal:** Authors connect their X accounts, choose which newsrooms get their tweets, content flows in automatically.
**Effort:** ~2.5 hours CC. 3 migrations.

## Design Decisions

- **Author chooses newsrooms** — explicit pick, not auto-assign. After connecting X via OAuth, author sees checkboxes for their newsrooms (nothing pre-selected).
- **Clean ownership** — one X account can feed multiple newsrooms, but each gets independent copies of ingested content. No shared bundles.
- **Connect anywhere** — X OAuth UI in BOTH /account settings AND /newsroom.

## What ships

### C1. X Accounts + newsroom assignment
`Desk::XAccountsController` at `/newsroom/x_accounts`.

- Migration: `create_x_account_newsrooms` join table (x_account_id, newsroom_id)
- Newsroom-scoped view of X accounts feeding this newsroom
- `/account` settings: "Connected Accounts → Newsroom Assignment" section

### C2. Ingestion fan-out
Modify `XIngestionJob` to create separate ContentBundle/Post per newsroom when an XAccount feeds multiple.

- Each newsroom gets its own independent copy — clean ownership, no shared bundles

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
