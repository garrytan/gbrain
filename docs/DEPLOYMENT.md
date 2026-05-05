# Deployment & Infrastructure

**Purpose:** Fly.io deployment, Docker, S3/CloudFront, email, and infrastructure config.
**When to read:** Before ANY `fly` command, S3/CloudFront code, email config, Dockerfile changes, or media URL work.
**Last updated:** 2026-02-22

> This is the authoritative source for deployment and infrastructure rules. CLAUDE.md links here.

## Fly.io Deployment

**Stack:** Fly.io (web+worker), Managed Postgres (external), AWS S3 + CloudFront

### CRITICAL — Production Safety for ALL `fly` commands

- `fly.toml` points to **PRODUCTION** (`garryslist`). Any `fly` command without `--app` hits production.
- **EVERY `fly` command targeting staging MUST include `--app garryslist-staging`** — no exceptions.
- **EVERY `fly mpg` command MUST use cluster ID** (from `fly mpg list`), never name.
- **Before running ANY destructive fly command** (deploy, ssh, scale, secrets set, machine destroy, volume destroy, database operations): stop and explicitly verify the `--app` flag is correct. State which environment you're targeting and confirm with the user.
- Destructive = anything that modifies state: `fly deploy`, `fly ssh console -C "..."`, `fly scale`, `fly secrets set/deploy`, `fly machine start/stop/destroy`, `fly volumes destroy`, `fly mpg destroy/detach`

```bash
# PRODUCTION (default — fly.toml)
fly deploy                    # Deploys to PRODUCTION
fly ssh console               # SSH into PRODUCTION

# STAGING (must always be explicit)
fly deploy --config fly.staging.toml --app garryslist-staging
fly ssh console --app garryslist-staging
fly logs --app garryslist-staging
```

> **Staging environment setup:** See [docs/ENVIRONMENT_SETUP.md](ENVIRONMENT_SETUP.md) for one-time staging setup, OAuth config, and DNS.

## Database Connection Budget

All 4 databases (primary, queue, cache, cable) live on **one Managed Postgres cluster** behind **PgBouncer** (Fly MPG built-in). Rails connects to PgBouncer, not Postgres directly.

**Cluster limits (Launch plan):**
- Postgres `max_connections`: 200
- PgBouncer `max_client_connections`: 500
- PgBouncer `max_db_connections`: 150 (per database, to Postgres)

**Connection budget formula:**

```
per_machine_budget = pgbouncer_max_client_connections / total_machines
```

Split that budget across databases in `config/database.yml` based on usage. Primary (web requests) gets the most, cache gets the least. The pool sizes are the hard ceiling — Rails raises `ConnectionTimeoutError` when a pool is exhausted rather than opening more connections to the server.

**Design principle: crash workers, protect web.** If the database is under pressure, worker machines should exhaust their pools and fail fast (`ConnectionTimeoutError`) rather than saturating the shared connection limit and taking down web requests. This means:

- Keep pool sizes tight enough that `total_pools × machines ≤ pgbouncer_max_client_connections`
- Workers get smaller pools than web — a failed background job retries, a failed web request is a user-visible error
- If you add machines, recalculate the budget

**PgBouncer pool mode:** Currently **Session** mode (connection held for entire client session). Transaction mode would allow more multiplexing but requires `prepared_statements: false` in `database.yml` and verification that SolidQueue/SolidCache/SolidCable don't use session-level PG features (they don't — all use transaction-scoped row locks only).

**Where to find the values:**

| Value | Where to look |
|-------|---------------|
| `max_connections` (Postgres) | `fly ssh console --app garryslist -C "bin/rails runner 'puts ActiveRecord::Base.connection.execute(\"SELECT setting FROM pg_settings WHERE name = \'max_connections\'\").first[\"setting\"]'"` |
| `max_client_connections` (PgBouncer) | Fly dashboard → Managed Postgres → cluster → View Pooler Settings |
| `max_db_connections` (PgBouncer) | Same dashboard location |
| Pool mode (session/transaction) | Same dashboard location |
| Machine count | `fly status --app garryslist` — count web + worker machines |
| Per-DB pool sizes | `config/database.yml` production section, or from a running machine: `fly ssh console --app garryslist -C "bin/rails runner 'ActiveRecord::Base.configurations.configs_for(env_name: Rails.env).each { |c| puts \"#{c.name}: #{c.pool}\" }'"` |
| Actual connections in use | `fly ssh console --app garryslist -C "bin/rails runner 'ActiveRecord::Base.connection.execute(\"SELECT datname, count(*) FROM pg_stat_activity GROUP BY datname ORDER BY count DESC\").each { |r| puts \"#{r[\"datname\"]}: #{r[\"count\"]}\" }'"` |

**Formulas:**

```
# Max possible connections from all machines (theoretical ceiling)
max_possible = sum(pool_per_db) × total_machines

# This MUST be ≤ pgbouncer_max_client_connections (500)
# If it exceeds, machines will get PG::ConnectionBad errors (hard failure from PgBouncer)

# Per-machine budget (how to size pools)
per_machine_budget = pgbouncer_max_client_connections / total_machines
# Then split across databases: primary + queue + cable + cache = per_machine_budget

# Utilization (how close are we to the limit?)
utilization = actual_connections / pgbouncer_max_client_connections
# Green: < 50%, Yellow: 50-75%, Red: > 75%

# PgBouncer → Postgres pressure (per database)
# Each database's connections through PgBouncer must not exceed max_db_connections
# In session mode: pgbouncer→pg connections ≈ client connections (no multiplexing)
# In transaction mode: pgbouncer→pg connections << client connections (multiplexed)
pg_pressure_per_db = pool_for_db × total_machines
# This MUST be ≤ max_db_connections (150) for each database individually
# AND sum of all databases' pg connections MUST be ≤ max_connections (200)
```

**Quick health check (run from prod machine):**

```ruby
# Paste into: fly ssh console --app garryslist -C "bin/rails runner '...'"
conns = ActiveRecord::Base.connection.execute("SELECT datname, count(*) FROM pg_stat_activity GROUP BY datname ORDER BY count DESC")
total = 0
conns.each { |r| total += r["count"].to_i; puts "#{r["datname"]}: #{r["count"]}" }
max = ActiveRecord::Base.connection.execute("SELECT setting FROM pg_settings WHERE name = 'max_connections'").first["setting"].to_i
puts "Total: #{total} / #{max} direct PG connections"
puts "Utilization: #{(total.to_f / max * 100).round(1)}%"
```

**Tuning checklist:**
1. Run the quick health check above
2. Verify pool config matches `database.yml`
3. Run the formulas to confirm `max_possible ≤ 500` and `pg_pressure_per_db ≤ 150`
4. After changing pools, deploy and re-check actual connection counts

## Docker Build Architecture

The Dockerfile uses parallel build stages + BuildKit cache mounts for fast deploys:

```
base ──► build-base (adds gcc, nodejs, npm, etc.)
            │
     ┌──────┴──────┐
     │              │
 gems (cached)  node (cached)     ◄── run in parallel
     │              │
     └──────┬───────┘
            │
         build
            │
            ├─ COPY --from=gems (bundled gems)
            ├─ COPY --from=node (node_modules)
            ├─ COPY . (app code)
            ├─ npm run build (esbuild React)
            ├─ bootsnap precompile app/lib/
            └─ rails assets:precompile (Tailwind + Propshaft)
            │
         final (non-root user, entrypoint)
```

**Cache mounts** (persist across builds via BuildKit, NOT part of image layers):

| Mount Target | What It Caches | Impact |
|-------------|----------------|--------|
| `/usr/local/bundle/cache` | Downloaded `.gem` files | Adding 1 gem doesn't re-download 199 others |
| `/root/.npm` | npm download cache | Same benefit for npm packages |
| `/rails/tmp/cache` | Bootsnap + potential Tailwind cache | Faster asset precompilation |

**Design decisions:**
- `build-base` stage shared by `gems` and `node` — avoids duplicating build tool installation (DRY). The `gems` stage carries unnecessary nodejs (~60MB) but intermediate stages don't affect final image size.
- `npm ci` instead of `npm install` — faster, deterministic, fails if lock file is out of sync.
- No `COPY vendor/*` before gem install — `vendor/javascript/` contains importmap packages (autosize, choices.js), not gems. `COPY .` in the build stage handles it.
- Gem cache cleanup (`rm -rf ${BUNDLE_PATH}/ruby/*/cache`) removed — `--mount=type=cache` handles persistence outside the image layer, so cleanup was counterproductive.
- Bootsnap precompile runs in two places: once in `gems` stage (for gem bytecode, runs in parallel with npm) and once in `build` stage (for app code).

**Fly's remote builder** defaults to `--depot=auto` which uses Depot (distributed build cache) when available. No explicit `--depot` flag needed in deploy scripts.

**Typical deploy times:**

| Scenario | Time | Why |
|----------|------|-----|
| Code-only change | ~1-2 min | Gems + npm layers fully cached |
| Add one gem | ~2-3 min | Bundle cache mount means only new gem downloads |
| Add one npm package | ~1-2 min | npm cache mount, plus npm ci is fast |
| Ruby version change | ~6-9 min | Full rebuild (no cache hits) |

**Debugging slow deploys:**
1. Check build output for "CACHED" vs re-running on gem/npm layers
2. If cache isn't hitting: Fly's Depot cache may have been evicted. First deploy after eviction is slow, subsequent ones should be fast again.
3. `fly deploy --no-cache` to force a full rebuild (useful if cache is corrupted)
4. Check if `Gemfile.lock` or `package-lock.json` changed — any change invalidates that layer

**Validate Dockerfile locally:**
```bash
bin/docker-build-test         # Builds image locally, reports size
```

## S3 & CloudFront

**All media URLs MUST go through CloudFront** — the S3 bucket is private. This applies to both development and production.

- **NEVER use `s3_url` directly** — always use `public_url` or `cdn_url`
- `ContentMedia#public_url` - returns CDN URL (preferred for all media display)
- `ContentMedia#display_image_url` - returns appropriate URL for display (handles videos/thumbnails)
- Direct S3 URLs like `https://bucket.s3.amazonaws.com/...` will NOT work

**CloudFront URL Helper:**

`Post#featured_image_url(size)` returns CDN URLs in production, nil in development.

Views use pattern:
```erb
<%= post.featured_image_url(:card) || post.featured_image.variant(:card) %>
```

## Webhooks (External Services)

### Mosaic Video API

Mosaic sends webhook callbacks when video processing completes. Endpoint: `POST /webhooks/mosaic`.

**Local webhook testing with ngrok:**

1. Install ngrok: `brew install ngrok` (one-time)
2. Start tunnel: `ngrok http <PORT>` (use the PORT from `.env`)
3. Copy the `https://xxx.ngrok-free.dev` URL
4. Update `config/constants.yml` → `development:` → `mosaic:` → `webhook_base_url:` with the ngrok URL
5. Restart the Rails server (SolidQueue workers cache config at fork time)
6. `development.rb` already allows `*.ngrok-free.dev` hosts

**YAML override gotcha:** The `development:` section's `mosaic:` key completely replaces the `default:` section's `mosaic:` key (no deep merge). All node IDs must be duplicated in the dev section. If you add a new node ID to `default:`, add it to `development:` too.

**Verifying webhooks arrive:** Check ngrok's web inspector at `http://127.0.0.1:4040` — shows all requests with status codes and payloads.

### Resend Email

Webhook at `/webhooks/resend` receives email events. See [Email](#email) section below.

## Email

**Production:** Resend API (`:resend` delivery method). All outbound email sends from 4 purpose-specific subdomains (`mail.`, `news.`, `events.`, `notify.garryslist.org`) — the root domain no longer sends. See [docs/ENVIRONMENT_SETUP.md](ENVIRONMENT_SETUP.md#resend-email-delivery) for subdomain DNS setup. Webhook at `/webhooks/resend` receives events (sent/delivered/opened/clicked/bounced/complained) and creates `EmailEvent` records. `BounceInterceptor` suppresses delivery to bounced addresses. All outgoing emails tagged with mailer class via `ApplicationMailer#tag_for_resend`.

**Development (default):** Resend Robot shim (`resend_robot` gem) intercepts all Resend API calls and stores emails as JSON in `tmp/resend_robot/`. Every sent email auto-opens in the browser (like letter\_opener). Browse at `/dev/email`, or use `/resend-robot-read` and `/resend-robot-send` skills. `OPEN_EMAILS=0 bin/dev` disables the auto-open.

**Development (Resend):** `RESEND_IN_DEV=1 bin/dev` bypasses Resend Robot and sends real emails via Resend API. `DevRedirectInterceptor` rewrites all recipients to `garry@garryslist.org` and prefixes subjects with `dev debug [PORT] -`. Use this to test Resend delivery + webhook integration end-to-end.

**Signup Forensics:** `User.signup_metadata` (JSONB) captures IP, user agent, referrer, signup source at registration time. Visible in admin user detail under "Signup Forensics" collapsible.

**Admin UI:** User index shows "Bounced" badge. User detail has "Email Activity" card with per-email timeline (sent->delivered->opened->clicked) and clear bounce button. Email engagement data feeds into AI summary.

## Outlet Gates

Per-outlet wall in front of an outlet (e.g. pre-launch, members-only). Each outlet declares a `gate` method that returns one of three strategy classes — or `nil` for "open." See [docs/OUTLETS.md](OUTLETS.md#gate-strategies) for the full reference; a quick summary:

- `Outlets::Gates::AdminOnly` — requires `User#admin?`. Anonymous visitors get sent through `/sessions/new`; non-admin authenticated visitors get 403.
- `Outlets::Gates::EmailAllowlist.new(allowed_emails:, allowed_domains:)` — auth-method-agnostic email check. Same lockout flow as AdminOnly.
- `Outlets::Gates::SharedPassword.new(code:, headline:, subhead:, cta_label:)` — weak gate. Renders `pages/prelaunch` with a textbox; submitting the matching code sets a *signed* `:gated` cookie carrying the code (signed via `secret_key_base` so DevTools can't forge it).

**Wiring:** `Gated` controller concern (`app/controllers/concerns/gated.rb`) owns lockout dispatch — `enforce_gate` runs as a `before_action` after `set_current_outlet`, calls `gate.admits?(user:, cookies:)`, and renders the prelaunch view OR redirects to `/sessions/new` based on the gate type.

**No inherited default.** `Outlets::Hosted` does NOT supply a default gate — every outlet's `gate` method is explicit, typically a `case Rails.env`. Gates are security-critical config and shouldn't be silently inherited.

**Skipping the gate per controller:** `skip_before_action :enforce_gate`. The four auth controllers (sessions, oauth, magic_links, passwords) already do this so a locked-out user can sign in to satisfy the gate.

**Agent door:** `/agents/login?token=...&return_to=...` exchanges a 30-min `:agent_session` token (minted via `bin/rails 'agents:token[email]'`) for a signed `agent_pass` cookie that bypasses the outlet gate. The cookie does NOT log anyone in — admin/member pages still require normal sign-in. See [docs/OUTLETS.md](OUTLETS.md#agent-door).

**Cookie scope:** `:gated` is host-scoped via the browser. Outlets ↔ hosts are 1:1 — don't share hosts between outlets or the cookie leaks across them.

**To rotate a SharedPassword code:** edit the outlet's `gate` method and redeploy. Because the cookie is signed with the gate's code as the payload, every existing cookie stops admitting on the next request — no separate revocation list.

## OG Tags (v0.12)

Social sharing meta tags for all pages.

- **Posts:** Custom OG tags with `:og` variant (1200x630), fallback to `og-default.png`
- **Other pages:** Default OG tags from layout when no `content_for :head`
- **Constants:** `Post::OG_IMAGE_WIDTH` (1200), `Post::OG_IMAGE_HEIGHT` (630)

## Error Pages

Branded static HTML in `public/` (400, 404, 422, 500). Uses Fraunces + Source Sans 3 fonts, Golden Gate Bridge palette, dark mode support.

**To preview in development:** `ERROR_PAGES=1 bin/dev` then visit a bad URL.

## Rich Chat Embeds (v0.9.1)

- `{{tweet:URL}}` -> embedded tweet (60% scale via CSS transform)
- `{{card:URL}}` -> link preview card with og:image
- Plain Twitter URLs auto-converted to embeds

**Key files:** `app/helpers/application_helper.rb` (`markdown_with_chat_embeds()`), `app/views/shared/_link_card.html.erb`, `app/javascript/controllers/chat_controller.js`

## Flash Messages

All flash messages use the navbar speech bubble (`_navbar.html.erb` lines 26-41). It's a bridge-colored bubble that drops down from the bear logo with a dismiss button. **Do NOT suppress this with `content_for :suppress_flash`** — let the navbar handle it consistently everywhere.
