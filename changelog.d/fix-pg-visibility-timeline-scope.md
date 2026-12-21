---
bump: patch
important: security
---

**Apply timeline visibility filters in SQL before pagination and bind PostgreSQL RLS scope on timeline reads.**

### Fixed
- Applied case-insensitive diary visibility filtering inside SQL before `LIMIT` across `get_timeline`, `get_page` embedded timeline entries, `chronicle_day`, `chronicle_since`, `chronicle_on_this_day`, `chronicle_last_seen`, `volunteer_chronicle`, and `loadChronicleContext` using planner-safe `NOT ILIKE` predicates so pagination limits return visible entries without post-query truncation or query-plan regressions.
- Promoted `getTimeline`, `getTimelineForDate`, `getSince`, `getOnThisDay`, and `getLastSeen` to `ScopedRead` and routed them and their post-query trust/quoting lookups through scoped PostgreSQL read transactions so `GBRAIN_RLS_SCOPE_BINDING=1` binds `app.scopes` under non-owner `NOBYPASSRLS` roles.
