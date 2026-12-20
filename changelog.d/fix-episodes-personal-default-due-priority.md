---
important: regression
---
**Prevent auto-enrolled personal-default episodes from preempting explicit episode enrollments during scheduled maintenance.**

### Fixed
- **Deterministic scheduled episode selection across explicit and auto-enrolled partitions** — `due()` in `src/core/episodes/sync.ts` now anchors each uninitialized `personal_default` input (`due === 0`) to its fixed enrollment timestamp (clamped to `now`) rather than epoch zero and breaks equal-due ties in favor of explicit operator enrollments before comparing random `epoch` UUIDs. This stops `#12906` auto-enrollment from preempting explicit partitions on scheduled ticks without starving `personal_default` on subsequent intervals. `syncDueEpisodes()` also now reports `more` as `true` when other enrollments remain due after syncing the selected partition.
