# Analytics (Ahoy)

First-party visit/event tracking via [Ahoy](https://github.com/ankane/ahoy). Replaces PostHog.

**Separate database:** Analytics tables live in their own logical database (`analytics` in `config/database.yml`) on the same Postgres cluster as the primary DB. Models inherit from `AnalyticsRecord`, which calls `connects_to database: { writing: :analytics, reading: :analytics }`.

**Cross-DB foreign keys are impossible.** `user_id` and `newsroom_id` on `ahoy_visits`/`ahoy_events` are plain `bigint` columns with no FK constraint — the referenced rows live in the primary DB. Rails `belongs_to` works for single-record loads (`visit.user`, `event.newsroom`) because Active Record issues a separate query per connection, but **JOINs across databases do NOT work**. For analytics queries that need user or newsroom data, run a two-step query: first collect IDs from the analytics DB, then look them up in the primary DB.

## Ahoy::Visit

**Table:** `ahoy_visits` (analytics DB)

One row per visitor per visit window (Ahoy default: 4 hours of inactivity opens a new visit). Created by `Ahoy::Tracker` on first request in the window.

### Columns

| Column | Type | Notes |
|--------|------|-------|
| visit_token | string | Unique cookie-stored token for this visit (unique index) |
| visitor_token | string | Persistent cookie-stored token across visits (same browser) |
| user_id | bigint | Primary-DB User. Nil for anonymous visits. No FK (cross-DB). |
| newsroom_id | bigint | Primary-DB Newsroom. Set from `current_outlet` at visit creation. No FK (cross-DB). |
| ip | string | IP address. **Masked** (last octet zeroed) — `Ahoy.mask_ips = true`. |
| user_agent | text | Raw UA string |
| referrer | text | Full referrer URL |
| referring_domain | string | Parsed domain from referrer |
| landing_page | text | First URL visited. **Magic-link tokens are scrubbed** before storage (see `config/initializers/ahoy.rb`). |
| browser | string | Parsed from UA (e.g. "Chrome", "Safari") |
| os | string | Parsed from UA |
| device_type | string | "Desktop", "Mobile", "Tablet", "Bot" |
| country, region, city | string | GeoIP lookup from MaxMind |
| latitude, longitude | float | GeoIP lookup |
| utm_source, utm_medium, utm_term, utm_content, utm_campaign | string | Parsed from landing page query string |
| app_version, os_version, platform | string | Mostly null for web visits |
| started_at | datetime | Visit start time |

### Indexes

- `visit_token` (unique)
- `user_id`
- `[newsroom_id, started_at]` — the primary query path for per-newsroom stats

### Associations

- `has_many :events` → Ahoy::Event (same DB)
- `belongs_to :user, optional: true` → User (cross-DB, single-record only)
- `belongs_to :newsroom, optional: true` → Newsroom (cross-DB, single-record only)

### Quirks

- **Bot filtering is on.** Ahoy skips visit creation for requests with bot-like UAs. This means visit counts are already de-botted — don't filter again in application queries.
- **No IP geolocation for masked IPs beyond /24.** Because `mask_ips = true`, city-level accuracy drops. Country/region are usually fine.
- **Cross-DB `.user` and `.newsroom` loads are N+1-prone.** Preload in bulk: collect IDs, then one `User.where(id: ids)` / `Newsroom.where(id: ids)` query.

---

## Ahoy::Event

**Table:** `ahoy_events` (analytics DB)

A single analytics event tied to a Visit. Most rows are `$pageview` events emitted server-side by `PostsController#track_pageview`.

### Columns

| Column | Type | Notes |
|--------|------|-------|
| visit_id | bigint | FK to ahoy_visits (same DB, real index only — Ahoy convention omits the FK constraint) |
| user_id | bigint | Denormalized from visit.user_id for fast user-scoped queries. No FK (cross-DB). |
| newsroom_id | bigint | Denormalized from visit.newsroom_id. No FK (cross-DB). |
| name | string | Event name. Conventional prefix: `$pageview`, `$click`, etc. |
| properties | jsonb | Arbitrary event properties (e.g. `{slug: "my-post"}` for pageviews) |
| time | datetime | Event timestamp |

### Indexes

- `[name, time]` — time-series queries for a specific event type
- `properties` GIN (jsonb_path_ops) — `properties @> '{slug: "..."}'` queries
- `visit_id`
- `user_id`
- `[newsroom_id, time]`
- `[newsroom_id, name, time]` — the primary query path for per-newsroom event counts

### Associations

- `belongs_to :visit` → Ahoy::Visit (same DB)
- `belongs_to :user, optional: true` → User (cross-DB)
- `belongs_to :newsroom, optional: true` → Newsroom (cross-DB)

### Conventions

- **`$pageview` events carry a slug.** `PostsController#track_pageview` sets `properties = {slug: post.slug}`. Queries against post views use `properties ->> 'slug'`.
- **No client-side JS beacon.** All events are server-side. Time-on-page is inferred from window-function deltas between consecutive pageviews in the same visit (see `PostMetricsSync`).

---

## Retention

`AhoyPruneJob` runs daily at 4:30am PT and deletes visits + events older than 180 days in 10k-row batches. The window is set by `AhoyPruneJob::RETENTION_DAYS`. Events are deleted first (before visits) so there are no orphan events if the visit DELETE takes multiple batches.

---

## Query Recipes

### Pageviews per post in the last 7 days (single newsroom)

```sql
SELECT properties ->> 'slug' AS slug, COUNT(*) AS views
FROM ahoy_events
WHERE name = '$pageview'
  AND newsroom_id = <id>
  AND time >= NOW() - INTERVAL '7 days'
  AND properties ->> 'slug' IS NOT NULL
GROUP BY slug
ORDER BY views DESC;
```

### Median time-on-page per post (window function)

```sql
WITH pages AS (
  SELECT
    properties ->> 'slug' AS slug,
    EXTRACT(EPOCH FROM (
      LEAD(time) OVER (PARTITION BY visit_id ORDER BY time) - time
    )) AS seconds
  FROM ahoy_events
  WHERE name = '$pageview'
    AND time >= NOW() - INTERVAL '30 days'
    AND properties ->> 'slug' IS NOT NULL
)
SELECT slug, percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) AS median_seconds
FROM pages
WHERE seconds BETWEEN 1 AND 1800
GROUP BY slug;
```

Clamping to 1..1800 seconds filters out absurd gaps (e.g. user left the tab open overnight) and zero-second consecutive events. The last pageview in each visit has a NULL `seconds` (no following event to LEAD to) and drops out naturally via the BETWEEN filter.

### Unique visitors per day (for FunnelSnapshot)

```sql
SELECT DATE(started_at) AS day, COUNT(DISTINCT visitor_token) AS visitors
FROM ahoy_visits
WHERE newsroom_id = <id>
  AND started_at >= NOW() - INTERVAL '30 days'
GROUP BY day
ORDER BY day;
```

### Cross-DB user lookup pattern

```ruby
# Get logged-in users who viewed a post in the last day
visitor_ids = Ahoy::Event
  .where(name: "$pageview")
  .where("properties ->> 'slug' = ?", slug)
  .where("time >= ?", 1.day.ago)
  .where.not(user_id: nil)
  .distinct
  .pluck(:user_id)

users = User.where(id: visitor_ids).includes(:membership)
```

Do NOT attempt `Ahoy::Event.joins(:user)` — it crashes because the two tables live in different databases.
