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
`Desk::MediaController` at `/newsroom/media`. Scoped transitively through bundle chain.

- No migration needed. Media inherits newsroom through ContentSource → ContentBundle → Post.

### B4. ContentBundle newsroom_id FK
Migration only — no new controller. Simplifies media scoping queries.

- Migration: `add_column :content_bundles, :newsroom_id` + backfill via Post FK + index
- Fixes TODOS.md P2 (BundleMergeGroups scoping)

### B5. TODOS.md scoping fixes
Fix remaining cross-newsroom bugs in admin controllers that won't migrate to /newsroom:
- DigestsController unscoped embeddable posts (P2)
- TakedownsController unscoped post lookup (P3)
- Nav counts cache key scoped by newsroom (P3)

## Result

After Phase B ships: editors can organize posts into stories and channels, browse media, all scoped to their newsroom. Cross-newsroom data leaks are fixed.
