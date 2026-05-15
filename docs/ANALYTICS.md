# Analytics

First-party visit + event tracking via [Ahoy](https://github.com/ankane/ahoy). Replaced PostHog in PR #907 (April 2026). PostHog is fully removed — do not reintroduce it.

For column-level schema details, see [docs/schema/analytics.md](schema/analytics.md). This doc is the architectural + operational guide.

## Why first-party

PostHog cost real money at our traffic level, got blocked by ad blockers (mitigated by a reverse-proxy hack that added latency + complexity), and gave us no SQL access without paying more. Ahoy gives us:

- Cookies + tokens stored on our domain — ad blockers can't see it
- Standard Postgres — `SELECT` whatever we want, JOIN against the rest of our data
- One less third-party SaaS in the critical path
- Newsroom-scoped at the storage layer, not as a filter applied later

Tradeoff: we own the schema, the retention policy, and the bot filtering. Ahoy gives us reasonable defaults but we maintain them now.

## Architecture

```
Request
  → ApplicationController#set_current_outlet (sets Current.newsroom from request.host)
  → Ahoy::Tracker (gem)
  → Ahoy::Store (custom — app/services/ahoy/store.rb)
      ├── stamp newsroom_id from Current.newsroom
      ├── scrub :token path segments from landing_page + referrer
      └── drop visit if Current.newsroom is nil → Sentry warning
  → ahoy_visits / ahoy_events on the analytics DB shard
```

**Database topology:**
- `ahoy_visits` and `ahoy_events` live on a **separate `analytics` shard** (`AnalyticsRecord` uses `connects_to`).
- `FunnelSnapshot` lives on **primary** — it's a denormalized rollup, not raw analytics.
- Cross-shard JOINs are not possible. Two-step queries only (collect IDs from analytics, look up in primary).

## The custom Ahoy::Store

Lives at `app/services/ahoy/store.rb`. Inherits `Ahoy::DatabaseStore` and overrides `track_visit` + `track_event` to do three things:

### 1. Newsroom stamping

Every visit and event is tagged with `newsroom_id` from `Current.newsroom` at write time. This is the foundation of newsroom-scoped analytics — no after-the-fact joining required.

`Current.newsroom` is set in `ApplicationController#set_current_outlet` from `request.host`. See [docs/OUTLETS.md](OUTLETS.md) for how outlet resolution works.

### 2. Token URL scrubbing

Magic-link, password-reset, unsubscribe, RSVP, and draft-review URLs carry single-use credentials in the path (e.g. `/auth/magic_link/abc123`). Without scrubbing, those tokens get persisted verbatim in `ahoy_visits.landing_page` for the retention window — a credential-leak waiting to happen.

The scrubber is **derived from `Rails.application.routes` at boot**: any route with a `:token` path segment gets a regex built for it, and the matched token segment is replaced with `[REDACTED]` in `landing_page` and `referrer`.

**Adding a new token-bearing route requires no Ahoy changes.** routes.rb is the single source of truth.

Test coverage walks the route table and asserts every `:token` route is scrubbed (`test/services/ahoy/store_test.rb`). If you add a `:token` route, no test changes needed — the property-based test catches it automatically.

### 3. Drop untagged visits

If `Current.newsroom` is nil at write time, the visit is dropped and a Sentry warning fires (`Ahoy visit dropped: Current.newsroom is nil`). This catches:

- Race conditions where Ahoy fires before `set_current_outlet`
- Background contexts that shouldn't be tracking but somehow are
- Bugs in outlet resolution

Untagged visits would inflate site-wide totals without contributing to any newsroom's funnel — worse than nothing because they hide bugs in the outlet resolver. The Sentry signal makes the problem visible.

### 4. Skip Ahoy on machine-to-machine API controllers

`Api::McpController` (and any future `ActionController::API` controllers serving machine-to-machine traffic) calls `skip_before_action :track_ahoy_visit, raise: false` plus `skip_around_action :set_ahoy_request_store, raise: false`. Reasons:

- MCP calls aren't "visits" — they're agent traffic, not page views. Tracking them creates garbage rows in `ahoy_visits` that pollute funnel analytics.
- Ahoy's `VisitProperties#initialize` reads `request.params`, which triggers Rails' JSON param parser and drains `rack.input`. Under Puma + HTTP/2 + Fly's edge, the body stream doesn't respond to `:rewind`, so any downstream code that re-reads the body gets empty bytes. This broke `POST /api/mcp` in production (the `mcp` gem reads `request.body.read` after the transport boundary; it was getting `""` and returning `{"error":"Invalid JSON"}`). See v1.34.18.1.

When adding new machine-to-machine API controllers, do the same skip. If you're building a user-facing API where visit tracking IS desired, leave Ahoy on but make sure no downstream code re-reads `rack.input` (or rebuild it from `request.raw_post` in the action).

## Funnel snapshots

`FunnelSnapshot` is a hourly per-(date, newsroom_id) rollup powering the admin dashboard. Pre-Ahoy, the dashboard queried PostHog live and timed out on 30-day ranges. Now it's a denormalized SUM.

- **Service:** `app/services/funnel_snapshot_service.rb`
- **Job:** `FunnelSnapshotJob` runs hourly at minute 30 (`config/recurring.yml`)
- **Backfill:** `rake funnel:backfill[days]` re-populates historical rows from current Ahoy data
- **Idempotent:** backfill always overwrites — late-arriving data self-heals on the next run

Visitors are newsroom-scoped (per-newsroom Ahoy query). Signups + applications are currently site-wide concepts (one `Membership` per user) and recorded against the default newsroom only — other newsrooms store 0 until they grow their own signup flows.

## Retention

`AhoyPruneJob` runs daily at 4:30am PT and deletes visits + events older than 180 days. Tune the window in the job class if storage becomes a concern.

## Recurring jobs related to analytics

| Job | Schedule | What it does |
|-----|----------|--------------|
| `FunnelSnapshotJob` | Hourly at :30 | Upsert today's funnel row per newsroom |
| `PostMetricsSyncJob` | Every 15 min | Sync per-post view + time-on-page from Ahoy events |
| `AhoyPruneJob` | Daily at 4:30am PT | Delete visits + events older than 180 days |

## Operational debugging

**"Are hits being recorded?"**

```bash
fly ssh console --app garryslist -C "bin/rails runner \"
  puts 'last 5min: ' + Ahoy::Visit.where('started_at > ?', 5.minutes.ago).count.to_s
  puts 'by newsroom: ' + Ahoy::Visit.where('started_at > ?', 1.hour.ago).group(:newsroom_id).count.inspect
\""
```

**"Why is a newsroom showing zero visitors?"**

Check `Current.newsroom` resolution for that newsroom's host. See [docs/OUTLETS.md](OUTLETS.md). If the outlet module isn't found, every visit drops and Sentry fires.

**"A token leaked into landing_page"**

The scrubber is route-based. Either the route doesn't have a `:token` path segment, or the URL came in with the token in a query string instead of the path. Query-string tokens are not currently scrubbed — refactor the route to use a path segment if leakage matters.

**"FunnelSnapshot has stale data"**

```ruby
FunnelSnapshot.update_all(visitors: nil)
FunnelSnapshotJob.perform_later
```

Then `rake funnel:backfill[N]` for historical days. The service overwrites unconditionally now (was previously skip-if-present, removed in PR #907).

## Pitfalls

- **No cross-shard JOINs.** `Ahoy::Visit.joins(:user)` works as a single-record load (`visit.user`), but `Ahoy::Visit.joins(:user).where(users: {...})` does NOT — that's a JOIN and the `users` table isn't on the analytics shard. Two-step queries only.
- **Bot filtering is on at the gem level.** Visit counts are already de-botted — don't filter again in app queries.
- **IPs are masked to /24.** `Ahoy.mask_ips = true`. City-level GeoIP gets fuzzy.
- **`Ahoy::Visit.distinct.count(:visitor_token)` is the canonical "unique visitors" query.** Don't use `count` (counts visits, not visitors) or `distinct.count(:user_id)` (drops anonymous traffic).

## Related docs

- [docs/schema/analytics.md](schema/analytics.md) — column-level schema
- [docs/OUTLETS.md](OUTLETS.md) — `Current.newsroom` resolution
- [docs/JOBS.md](JOBS.md) — recurring job patterns, base classes
- [docs/SECURITY.md](SECURITY.md) — auth + permissions
