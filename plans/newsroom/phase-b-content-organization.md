---
status: planned
branch: bradgessler/newsroom/phase-b
depends_on: bradgessler/newsroom/phase-a
---

# Phase B: Content Organization

**Goal:** Editors can organize posts into stories and channels within their newsroom.
**Effort:** ~2.5 hours CC. 3 migrations.

## What ships

### B1. Stories + newsroom_id FK
`Desk::StoriesController` at `/newsroom/stories`. Decompose into sub-resources.

- Migration: `add_column :stories, :newsroom_id` + backfill + NOT NULL + index
- Fixes TODOS.md P1 (cross-newsroom post writes) and P2 (unscoped suggested posts)

### B2. Channels + newsroom_id FK
`Desk::ChannelsController` at `/newsroom/channels`. Wrap existing logic.

- Migration: `add_column :channels, :newsroom_id` + backfill + NOT NULL + index

### B3. Media (scoped view)
`Newsrooms::MediaController` at `/newsrooms/:slug/media`. Scoped transitively — NOT via a direct FK.

- No migration needed. Media scopes via `ingesting_x_account → newsroom_x_accounts` (see Phase C) for raw ingested media, and via `Post → newsroom_id` for attached media.

### B4. ~~ContentBundle newsroom_id FK~~ → Superseded

**Decision (2026-04-08):** ContentBundles are **global raw material**, not tenant content. An X account followed by 3 newsrooms produces ONE bundle, visible to all 3 via the `newsroom_x_accounts` join table (Phase C). Do NOT add `newsroom_id` to `content_bundles`.

The column was added in PR #700 as part of the schema-drift reconciliation and is currently nullable with a `Newsroom.first` default callback. It is **dead weight** and should be dropped in a follow-up migration after Phase C lands the join table. See decision rationale in overview.md's decision log.

Rule of thumb: **editorial = tenant-scoped (posts, stories, channels), raw = global (bundles, sources, x_accounts).**

### B5. TODOS.md scoping fixes
Fix remaining cross-newsroom bugs in admin controllers that won't migrate to /newsroom:
- DigestsController unscoped embeddable posts (P2)
- TakedownsController unscoped post lookup (P3)
- Nav counts cache key scoped by newsroom (P3)

## Result

After Phase B ships: editors can organize posts into stories and channels, browse media, all scoped to their newsroom. Cross-newsroom data leaks are fixed.
