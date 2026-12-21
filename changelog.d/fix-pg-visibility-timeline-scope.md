---
bump: patch
important: security
---

**Apply chronicle timeline visibility filters in SQL before pagination and bind PostgreSQL RLS scope on timeline reads.**

### Fixed
- Applied remote diary visibility filtering inside SQL before `LIMIT` across `chronicle_day`, `chronicle_since`, `chronicle_on_this_day`, `chronicle_last_seen`, `volunteer_chronicle`, and `loadChronicleContext` so pagination limits return visible entries without post-query truncation.
- Promoted `getTimeline`, `getTimelineForDate`, `getSince`, `getOnThisDay`, and `getLastSeen` to `ScopedRead` and routed them through `withScopedReadTransaction` in `PostgresEngine` so `GBRAIN_RLS_SCOPE_BINDING=1` binds `app.scopes` under non-owner `NOBYPASSRLS` roles.
