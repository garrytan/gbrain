# Maintenance Guide

Operational tasks, troubleshooting, and ongoing maintenance. For initial setup, see `README.md`.

## Deployment (Fly.io)

### Deploy
```bash
bin/deploy-staging            # Deploy to staging (garryslist.dev)
bin/deploy-prod               # Deploy to production with confirmation (garryslist.org)
fly deploy                    # Deploy prod directly (no confirmation)
fly status                    # Check app status
fly logs                      # Tail logs (web + worker)
```

### Docker Build Architecture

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
- `build-base` stage shared by `gems` and `node` — avoids duplicating build tool installation (DRY). The `gems` stage carries unnecessary nodejs (~60MB) but this is fine since intermediate stages don't affect final image size.
- `npm ci` instead of `npm install` — faster, deterministic, fails if lock file is out of sync.
- No `COPY vendor/*` before gem install — `vendor/javascript/` contains importmap packages (autosize, choices.js), not gems. `COPY .` in the build stage handles it.
- Gem cache cleanup (`rm -rf ${BUNDLE_PATH}/ruby/*/cache`) removed — the `--mount=type=cache` handles persistence outside the image layer, so cleanup was counterproductive.
- Bootsnap precompile runs in two places: once in `gems` stage (for gem bytecode, runs in parallel with npm) and once in `build` stage (for app code).

**Typical deploy times:**

| Scenario | Time | Why |
|----------|------|-----|
| Code-only change | ~1-2 min | Gems + npm layers fully cached |
| Add one gem | ~2-3 min | Bundle cache mount means only new gem downloads |
| Add one npm package | ~1-2 min | npm cache mount, plus npm ci is fast |
| Ruby version change | ~6-9 min | Full rebuild (no cache hits) |

**Validate Dockerfile locally:**
```bash
bin/docker-build-test         # Builds image locally, reports size
```
Requires Docker Desktop or OrbStack: `brew install orbstack`

**Fly's remote builder** defaults to `--depot=auto` which uses Depot (distributed build cache) when available. No explicit `--depot` flag needed in deploy scripts.

### Debugging Slow Deploys

If deploys regress:
1. Check build output for "CACHED" vs re-running on gem/npm layers
2. If cache isn't hitting: Fly's Depot cache may have been evicted. First deploy after eviction is slow, subsequent ones should be fast again.
3. `fly deploy --no-cache` to force a full rebuild (useful if cache is corrupted)
4. Check if `Gemfile.lock` or `package-lock.json` changed — any change invalidates that layer

### Database
```bash
fly postgres connect -a garryslist-db   # Connect to Postgres (psql)
fly ssh console -C "bin/rails db:migrate"  # Run migrations
fly ssh console -C "bin/rails console"     # Rails console
```

### Secrets
```bash
fly secrets list              # List all secrets
fly secrets set KEY=value     # Set a secret
```

Required secrets:
- `RAILS_MASTER_KEY` - From `config/master.key`
- `DATABASE_URL` - Auto-set by `fly postgres attach`
- `CLOUDFRONT_HOST` - Optional, e.g. `d1234abcd.cloudfront.net`

## Staging Environment

**URL:** https://garryslist.dev
**App:** `garryslist-staging` on Fly.io
**RAILS_ENV:** `staging` (separate from production)

### Deploy to Staging / Production

```bash
bin/deploy-staging              # Deploy current branch to staging
bin/deploy-prod                 # Deploy to production (with confirmation)
```

### How Staging Differs from Production

| Aspect | Production | Staging |
|--------|-----------|---------|
| Domain | garryslist.org | garryslist.dev |
| RAILS_ENV | production | staging |
| Database | Managed Fly Postgres | Managed Fly Postgres (single-node) |
| S3/CloudFront | garryslist-prod bucket | Shared (same bucket) |
| Email | Sends to real recipients | All redirected to garry@garryslist.org with [STAGING] prefix |
| Credentials | production.yml.enc | Symlink → production.yml.enc (same API keys) |
| Sentry | environment: production | environment: staging |
| VM | performance-2x, 4GB | shared-cpu-1x, 2GB |
| Machines | 2 web, 1 worker | 1 web, 1 worker |

### Staging Access Control

Staging is gated by an invite code to prevent public access:
```bash
fly secrets set INVITE_CODE=staging --app garryslist-staging
```

With `INVITE_CODE` set, unauthenticated visitors see an "under construction" page. Access the site by visiting `https://garryslist.dev?invite=staging` (sets a cookie), or by logging in.

### Staging Email Redirect

All emails on staging are intercepted by `StagingRedirectInterceptor`:
- Recipients rewritten to `garry@garryslist.org`
- Subject prefixed with `[STAGING]`
- Original recipient logged

### One-Time Setup

Run these once to create the staging infrastructure:

```bash
# 1. Create staging app
fly apps create garryslist-staging

# 2. Create staging Managed Postgres with PostGIS
#    IMPORTANT: Use a plan with enough RAM for pg_restore of prod backup.
#    The "basic" plan (256MB) will OOM. Use "starter" (2GB) or higher.
#    Must use --enable-postgis-support (required by db/structure.sql).
#    Must use --pg-major-version 17 (structure.sql has v17-only features).
fly mpg create --name garryslist-staging-db \
  --region sjc \
  --enable-postgis-support \
  --pg-major-version 17
# Select "Starter" plan or higher when prompted (NOT basic/development).

# 3. Attach DB (auto-sets DATABASE_URL)
#    IMPORTANT: Use cluster ID, not name — name lookup is broken.
#    Get the cluster ID from: fly mpg list
fly mpg attach <CLUSTER_ID> --app garryslist-staging

# 4. Create additional databases for SolidCache/Queue/Cable
#    Managed Postgres doesn't let the app user CREATE DATABASE,
#    so these must be created manually via fly mpg.
fly mpg databases create <CLUSTER_ID> --name garryslist_cache_staging
fly mpg databases create <CLUSTER_ID> --name garryslist_queue_staging
fly mpg databases create <CLUSTER_ID> --name garryslist_cable_staging

# 5. Enable pgvector (BEFORE first deploy!)
#    Dashboard → Managed Postgres → cluster → Extensions → toggle on "vector"
#    Without this, pg_restore will fail to create tables with vector columns.

# 6. Set secrets (ALWAYS use --app to avoid hitting production!)
fly secrets set \
  RAILS_MASTER_KEY="$(cat config/credentials/production.key)" \
  --app garryslist-staging

# 7. Sentry (REQUIRED — structured logging + error tracking)
fly secrets set SENTRY_DSN="https://f746e605e697cb82288ffa1eb01af0f1@o4510786856157184.ingest.us.sentry.io/4510786857009152" --app garryslist-staging

# 8. First deploy
#    bin/release auto-detects empty DB and restores latest prod backup.
#    Staged secrets are picked up automatically on first deploy
#    (no need for fly secrets deploy).
bin/deploy-staging

# 9. Verify machines (expect 1 web + 1 worker, both started)
fly machine list --app garryslist-staging
# If extra machines exist: fly scale count web=1 worker=1 --app garryslist-staging --yes

# 10. Add custom domain (garryslist.dev)
fly certs add garryslist.dev --app garryslist-staging
# Then configure DNS (see Custom Domain DNS below)

# 11. Configure external services (see External Services Setup below)
```

**pgvector extension:** After creating the cluster, enable pgvector from the Fly dashboard:
1. Go to Fly dashboard → Managed Postgres → your cluster → **Extensions** tab
2. Toggle on `vector` for the primary database
3. Without this, tables with `vector(1536)` columns (channels, content_chunks, organizations, user_memories) will fail to create during pg_restore

**OAuth & APIs:** After first deploy, configure all external services (see [External Services Setup](#external-services-setup) below).

### Staging Troubleshooting

**`fly mpg attach` fails with "not found":** Name lookup is broken for Managed Postgres. Always use the cluster ID instead of the name. Get it from `fly mpg list`.

**`fly secrets` hits production instead of staging:** `fly secrets` without `--app` defaults to `fly.toml` which is production. ALWAYS pass `--app garryslist-staging`.

**Postgres OOM during first deploy:** The `bin/release` script restores a production backup on first deploy. If the Managed Postgres plan is too small (basic = 256MB), it will OOM. Destroy the cluster and recreate with a bigger plan (starter = 2GB). Use cluster ID for all commands: `fly mpg destroy <CLUSTER_ID>`.

**`permission denied to create database` (garryslist_cache_staging):** Managed Postgres doesn't grant CREATE DATABASE to app users. Create the extra databases manually: `fly mpg databases create <CLUSTER_ID> --name garryslist_cache_staging` (also queue and cable).

**`SolidCable` NoMethodError / `connects_to` for nil:** Missing `staging` section in `config/cable.yml` (also check `queue.yml` and `cache.yml`).

**`schema "pgbouncer" already exists` or `must be owner of extension postgis`:** Managed Postgres pre-creates pgbouncer schema and postgis extension. The `bin/release` script avoids this by restoring a prod backup (via `pg_restore` which continues past errors) instead of running `db:prepare` with `structure.sql`.

**Secrets showing as "Staged":** `fly secrets set` stages secrets but doesn't deploy them. On first deploy, staged secrets are picked up automatically. For subsequent changes: `fly secrets deploy --app garryslist-staging`.

**pg_restore shows errors but restore completes:** Expected. pg_restore continues past errors (FK ordering, pre-existing extensions). As long as "Restore complete!" appears, the DB is usable. Run `db:migrate` to apply any pending migrations.

**Missing tables after first deploy (channels, content_chunks, etc.):** pgvector extension not enabled before deploy. Tables with `vector(1536)` columns silently fail during pg_restore. Enable pgvector from dashboard (Extensions tab), then either re-deploy or manually run `psql $DATABASE_URL < db/structure.sql` to create the missing tables (errors on existing tables are harmless).

**Rack::Attack 500 on every request (`solid_cache_entries` does not exist):** The cache database schemas weren't loaded. `bin/release` handles this now, but if it happens: SSH in and run `bin/rails runner "config = ActiveRecord::Base.configurations.configs_for(env_name: Rails.env, name: 'cache'); ActiveRecord::Base.establish_connection(config); load Rails.root.join('db/cache_schema.rb')"`.

**Fly API EOF errors:** Transient. Wait a minute and retry the command.

### Recreating Staging Postgres (if needed)

If the staging DB needs to be recreated (OOM, corruption, etc.):

```bash
# 1. Detach from app
fly mpg detach <OLD_CLUSTER_ID> --app garryslist-staging

# 2. Destroy old cluster
fly mpg destroy <OLD_CLUSTER_ID>

# 3. Create new cluster (select Starter or higher plan)
fly mpg create --name garryslist-staging-db \
  --region sjc \
  --enable-postgis-support \
  --pg-major-version 17

# 4. Attach new cluster (use NEW cluster ID from fly mpg list)
fly mpg attach <NEW_CLUSTER_ID> --app garryslist-staging

# 5. Create extra databases
fly mpg databases create <NEW_CLUSTER_ID> --name garryslist_cache_staging
fly mpg databases create <NEW_CLUSTER_ID> --name garryslist_queue_staging
fly mpg databases create <NEW_CLUSTER_ID> --name garryslist_cable_staging

# 6. Enable pgvector extension (required for channels, content_chunks, etc.)
#    Go to Fly dashboard → Managed Postgres → cluster → Extensions → toggle on "vector"

# 7. Deploy (bin/release auto-restores prod backup)
bin/deploy-staging
```

### Staging Operations

```bash
fly logs --app garryslist-staging           # Tail logs
fly ssh console --app garryslist-staging    # SSH into staging
fly status --app garryslist-staging         # Check status
fly secrets list --app garryslist-staging   # List secrets
fly machine list --app garryslist-staging   # Verify machines (expect 1 web + 1 worker)
```

**Expected machine state:** 1 web machine + 1 worker machine, both `started`. If extra machines appear (Fly sometimes creates duplicates), scale down:
```bash
fly scale count web=1 worker=1 --app garryslist-staging --yes
fly machine list --app garryslist-staging   # Verify, start any stopped machines
fly machine start <MACHINE_ID> --app garryslist-staging
```

### Custom Domain DNS (garryslist.dev)

Add these DNS records at your domain registrar (wherever garryslist.dev is registered):

| Type | Name | Value | Purpose |
|------|------|-------|---------|
| CNAME | `@` (or root) | `garryslist-staging.fly.dev` | Points domain to Fly.io staging app |
| AAAA | `@` (or root) | *(use if registrar doesn't support CNAME at root)* | Fly.io IPv6 — get from `fly ips list --app garryslist-staging` |
| A | `@` (or root) | *(use if registrar doesn't support CNAME at root)* | Fly.io IPv4 — get from `fly ips list --app garryslist-staging` |

**If your registrar doesn't support CNAME at root** (most don't for bare domains), use A + AAAA records instead:
```bash
# Get the IP addresses to use
fly ips list --app garryslist-staging
```

Then add the Fly.io TLS certificate:
```bash
fly certs add garryslist.dev --app garryslist-staging
fly certs show garryslist.dev --app garryslist-staging   # Check status (should say "Ready")
```

**Verification:** After DNS propagates (5-60 minutes), visit https://garryslist.dev — should load the staging app with a valid TLS certificate.

### External Services Setup

After deploying staging, configure these external services. All callback URLs use the staging domain (`garryslist.dev`). Production uses `garryslist.org`.

#### Google OAuth (Sign-in)

1. Go to [Google Cloud Console](https://console.cloud.google.com/) → **APIs & Services** → **Credentials**
2. Select your OAuth 2.0 Client ID (or create one: **Create Credentials** → **OAuth client ID** → **Web application**)
3. Under **Authorized redirect URIs**, add:
   - `https://garryslist.dev/auth/google/callback` (staging)
   - `https://garryslist.org/auth/google/callback` (production)
4. Under **Authorized JavaScript origins**, add:
   - `https://garryslist.dev` (staging)
   - `https://garryslist.org` (production)
5. Copy the **Client ID** and **Client Secret**
6. Store in Rails credentials:
   ```yaml
   google:
     client_id: "xxxx.apps.googleusercontent.com"
     client_secret: "GOCSPX-xxxx"
   ```

**Route:** `GET /auth/google` → `GET /auth/google/callback`

#### Google Maps API (Address Autocomplete)

1. Go to [Google Cloud Console](https://console.cloud.google.com/) → **APIs & Services** → **Library**
2. Enable these APIs:
   - **Maps JavaScript API** (frontend autocomplete)
   - **Geocoding API** (backend address lookup)
   - **Places API** (address autocomplete suggestions)
3. Go to **Credentials** → **Create Credentials** → **API key**
4. Restrict the key:
   - **Application restrictions:** HTTP referrers
   - **Website restrictions:** `https://garryslist.dev/*`, `https://garryslist.org/*`, `http://localhost:3000/*`
   - **API restrictions:** Maps JavaScript API, Geocoding API, Places API
5. Store in Rails credentials:
   ```yaml
   google:
     maps_api_key: "AIzaSy-xxxx"
   ```

#### X/Twitter OAuth 2.0 (Social Verification)

1. Go to [X Developer Portal](https://developer.x.com/en/portal/dashboard)
2. Select your project/app (or create one)
3. Go to **Settings** → **User authentication settings** → **Set up**
4. Configure:
   - **App permissions:** Read
   - **Type of App:** Web App, Automated App or Bot
   - **Callback URI / Redirect URL:**
     - `https://garryslist.dev/auth/x/callback` (staging)
     - `https://garryslist.org/auth/x/callback` (production)
     - `http://localhost:3000/auth/x/callback` (development)
   - **Website URL:** `https://garryslist.org`
5. Go to **Keys and tokens** → **OAuth 2.0 Client ID and Client Secret**
6. Store in Rails credentials:
   ```yaml
   x:
     oauth_client_id: "xxxx"
     oauth_client_secret: "xxxx"
     bearer_token: "xxxx"   # Also needed for X API v2 data fetching
   ```

**Route:** `GET /auth/x` → `GET /auth/x/callback`
**Auth method:** OAuth 2.0 with PKCE (S256)

#### LinkedIn OAuth 2.0 (Social Verification)

1. Go to [LinkedIn Developer Portal](https://www.linkedin.com/developers/apps)
2. Select your app (or create one: **Create app**)
3. Go to **Auth** tab
4. Under **OAuth 2.0 settings** → **Authorized redirect URLs for your app**, add:
   - `https://garryslist.dev/auth/linkedin/callback` (staging)
   - `https://garryslist.org/auth/linkedin/callback` (production)
   - `http://localhost:3000/auth/linkedin/callback` (development)
5. Under **Products** tab, request access to:
   - **Sign In with LinkedIn using OpenID Connect** (for `openid profile email` scopes)
   - **LinkedIn Consumer Solutions Platform** (for `r_verify r_profile_basicinfo` scopes)
6. Copy **Client ID** and **Primary Client Secret** from the **Auth** tab
7. Store in Rails credentials:
   ```yaml
   linkedin:
     client_id: "xxxx"
     client_secret: "xxxx"
   ```

**Route:** `GET /auth/linkedin` → `GET /auth/linkedin/callback`
**Scopes:** `openid profile email r_verify r_profile_basicinfo`

#### Resend (Email Delivery)

Staging sends emails from `@garryslist.org` addresses (shared credentials with production). All recipients are redirected to `garry@garryslist.org` by `StagingRedirectInterceptor`. No separate Resend domain is needed for staging unless you want to send from `@garryslist.dev`.

**Production domain setup (garryslist.org):**

1. Go to [Resend Dashboard](https://resend.com/domains) → **Domains** → **Add Domain**
2. Enter `garryslist.org`
3. Add the DNS records Resend provides:

| Type | Name | Value | Purpose |
|------|------|-------|---------|
| TXT | `@` | `v=spf1 include:resend.dev include:_spf.google.com ~all` | SPF — authorizes Resend + Google to send |
| CNAME | `resend._domainkey` | *(value from Resend dashboard)* | DKIM signing |
| CNAME | `r2._domainkey` | *(value from Resend dashboard)* | DKIM signing (second key) |
| TXT | `_dmarc` | `v=DMARC1; p=none;` | DMARC policy |

4. Click **Verify** in Resend dashboard (may take a few minutes for DNS propagation)
5. Store in Rails credentials:
   ```yaml
   resend:
     api_key: "re_xxxx"
     webhook_secret: "whsec_xxxx"
   ```

**Webhook setup (for email tracking: delivered/opened/bounced):**

You need **separate webhook endpoints** for production and staging because Resend signs each endpoint with a unique secret.

**Production webhook:**
1. Go to [Resend Dashboard](https://resend.com/webhooks) → **Webhooks** → **Add Webhook**
2. **Endpoint URL:** `https://garryslist.org/webhooks/resend`
3. **Events:** Select all: `email.sent`, `email.delivered`, `email.opened`, `email.clicked`, `email.bounced`, `email.complained`, `email.received`
4. Copy the **signing secret** → store as `resend.webhook_secret` in credentials

**Staging webhook:**
1. Go to [Resend Dashboard](https://resend.com/webhooks) → **Webhooks** → **Add Webhook**
2. **Endpoint URL:** `https://garryslist.dev/webhooks/resend`
3. **Events:** Same as production (all events)
4. Copy the **signing secret** → store as `resend.staging_webhook_secret` in credentials (the controller automatically uses this in staging env)

**Inbound reply domain (for email replies):**

Resend sends ALL `email.received` events to ALL webhook endpoints. The controller filters by reply domain so each environment only processes its own replies.

- **Production:** replies to `email-{id}@reply.garryslist.org` (already set up)
- **Staging:** replies to `email-{id}@reply.garryslist.dev` (needs setup below)

**Staging inbound setup (`reply.garryslist.dev`):**
1. Go to [Resend Dashboard](https://resend.com/domains) → **Domains** → **Add Domain**
2. Add `reply.garryslist.dev` as an inbound domain
3. Add **MX record** for `reply.garryslist.dev` in your DNS:

| Type | Name | Value | Priority |
|------|------|-------|----------|
| MX | `reply.garryslist.dev` | *(from Resend dashboard, e.g. `feedback-smtp.us-east-1.amazonses.com`)* | 10 |

4. Verify in Resend dashboard

**Note:** Staging emails are all redirected to `hello+staging@garryslist.org` by the `StagingRedirectInterceptor`, but the reply-to address uses `reply.garryslist.dev` so replies route back to the staging webhook.

**Optional: staging sending domain (garryslist.dev):**

Only needed if you want staging to send from `@garryslist.dev` instead of `@garryslist.org`:

1. Add `garryslist.dev` as a domain in [Resend Dashboard](https://resend.com/domains) → **Domains** → **Add Domain**
2. Add DNS records to garryslist.dev:

| Type | Name | Value |
|------|------|-------|
| TXT | `@` | `v=spf1 include:resend.dev ~all` |
| CNAME | `resend._domainkey` | *(from Resend dashboard)* |
| CNAME | `r2._domainkey` | *(from Resend dashboard)* |
| TXT | `_dmarc` | `v=DMARC1; p=none;` |

3. Verify in Resend dashboard

#### Credentials Summary

All credentials live in `config/credentials/production.yml.enc` (staging symlinks to the same file). Edit with:
```bash
EDITOR="code --wait" bin/rails credentials:edit --environment production
```

Required credential structure for OAuth + Maps + Email:
```yaml
google:
  client_id: "xxxx.apps.googleusercontent.com"
  client_secret: "GOCSPX-xxxx"
  maps_api_key: "AIzaSy-xxxx"

x:
  oauth_client_id: "xxxx"
  oauth_client_secret: "xxxx"
  bearer_token: "xxxx"

linkedin:
  client_id: "xxxx"
  client_secret: "xxxx"

resend:
  api_key: "re_xxxx"
  webhook_secret: "whsec_xxxx"              # Production webhook signing secret
  staging_webhook_secret: "whsec_xxxx"      # Staging webhook signing secret
```

#### OAuth Callback URL Quick Reference

| Provider | Staging | Production |
|----------|---------|------------|
| Google | `https://garryslist.dev/auth/google/callback` | `https://garryslist.org/auth/google/callback` |
| X/Twitter | `https://garryslist.dev/auth/x/callback` | `https://garryslist.org/auth/x/callback` |
| LinkedIn | `https://garryslist.dev/auth/linkedin/callback` | `https://garryslist.org/auth/linkedin/callback` |

### Scaling
```bash
fly scale show                # Current scale
fly scale count web=2         # Scale web processes
fly scale vm performance-2x --process-group worker  # Upgrade worker VM
```

### Worker Concurrency

Solid Queue workers are configured in `config/queue.yml`:
- **processes**: Set by `JOB_CONCURRENCY` env var (default: 1)
- **threads**: 3 per process

Total concurrent jobs = processes × threads

```bash
# Increase worker concurrency
fly secrets set JOB_CONCURRENCY=2   # 2 processes × 3 threads = 6 jobs
```

Recommended settings by machine type:
| Machine | JOB_CONCURRENCY | Concurrent Jobs |
|---------|-----------------|-----------------|
| performance-1x (1 CPU) | 1 | 3 |
| performance-2x (2 CPU) | 2 | 6 |
| performance-4x (4 CPU) | 4 | 12 |

For full setup info: `bin/rails fly:setup`

### Long-Running Tasks

**WARNING:** `fly ssh console` drops connections on long tasks (deploys kill machines, proxy timeouts). Don't use it for tasks that take more than a few minutes.

**Option 1: One-off machine** (recommended for batch jobs)
```bash
fly machine run . -c "bin/rails rag:sync" --vm-size shared-cpu-2x
```

**Option 2: tmux inside the machine**
```bash
fly ssh console
tmux new -s mytask
bin/rails rag:sync
# Ctrl+B, D to detach
# Reconnect later: fly ssh console, then tmux attach -t mytask
```

**Option 3: Background with nohup**
```bash
fly ssh console -C "nohup bin/rails rag:sync > /tmp/rag.log 2>&1 &"
fly ssh console -C "tail -100 /tmp/rag.log"  # check progress
```

## Cron Jobs (Solid Queue)

Recurring tasks are defined in `config/recurring.yml` and managed by Solid Queue.

| Job | Schedule | Description |
|-----|----------|-------------|
| `XSyncAllJob` | Every hour at :00 | Sync all active X accounts |
| `BlocklistSyncJob` | Daily at 5am | Incremental block list sync from X API |
| `NewsCrawlJob` | Every 6 hours at :30 | Crawl news publication RSS feeds |
| `ReadingChannelSyncService` | Daily at 2am | Sync reading behavior into channel preferences |
| `DigestGenerationJob` | Saturday 9pm | Generate weekly email digest |
| `SolidQueue::Job.clear_finished_in_batches` | Every hour at :12 | Clean up completed jobs |

### Queue Monitoring

```bash
bin/rails queue:status         # One-time status check
bin/rails queue:watch          # Live dashboard (refreshes every 3s)
bin/rails queue:workers        # Check if workers are alive
bin/rails queue:doing          # What workers are doing (ps + DB queries)
bin/rails queue:failures       # Detailed failure info
bin/rails queue:retry_failed   # Retry all failed jobs
bin/rails queue:clear_failed   # Clear failed jobs without retrying
```

### Timeouts & Thresholds

| Timeout | Value | Purpose |
|---------|-------|---------|
| ProcessJob OVERALL_TIMEOUT | 15 minutes | Max time for a single ProcessJob |
| PostReingestJob TIMEOUT | 15 minutes | Max time for reingest |
| System monitoring threshold | 16 minutes | When to consider workers dead |

**Key insight:** Jobs can legitimately run for 15 minutes. System monitoring uses 16 minutes (15 min + 1 min buffer) as the "something is wrong" threshold.

- `queue:workers` uses 11-minute threshold to detect dead workers
- Workers with no heartbeat in 11+ minutes are flagged as dead
- Claimed jobs running less than 10 minutes are normal

### Stuck/Dead Worker Recovery

```bash
# Check claimed jobs (being processed)
bin/rails runner "SolidQueue::ClaimedExecution.includes(:job).each { |c| puts c.job.class_name }"

# Release stuck claimed jobs (only if >16 min old)
bin/rails runner "SolidQueue::ClaimedExecution.where('created_at < ?', 16.minutes.ago).find_each { |c| c.job.prepare_for_execution; c.destroy }"

# Clear dead worker registrations (16+ min stale heartbeat)
bin/rails runner "SolidQueue::Process.where('last_heartbeat_at < ?', 16.minutes.ago).destroy_all"
```

### ProcessJob Telemetry

```bash
# Find what an XPost is doing
bin/rails runner "xp = XPost.find(ID); puts xp.processing_step; puts ProcessingRun.where(x_post: xp).last&.status"

# See outcomes for a specific run
bin/rails runner "ProcessingRun.find(ID).outcomes.each { |o| puts \"#{o.operation_type}: #{o.outcome} (#{o.duration_ms}ms)\" }"

# Recent errors across all runs
bin/rails runner "ProcessingOutcome.where(outcome: 'api_error').order(created_at: :desc).limit(10).each { |o| puts o.error_message }"

# IngestLog timeline for an XPost
bin/rails runner "IngestLog.where(x_post_id: ID).order(:created_at).each { |l| puts \"[#{l.level}] #{l.step}: #{l.message}\" }"
```

### Research Telemetry (PostReingestJob)

```bash
# See tool call progress during Phase 1 research
bin/rails runner "run = ProcessingRun.last; puts run.current_step_detail"
# Output: {"tool_call_count"=>5, "last_tool"=>"search_knowledge", "last_tool_at"=>"2026-02-02T10:30:00Z"}

# Phase timing
bin/rails runner "run = ProcessingRun.last; puts \"Phase 1: #{run.phase_1_duration}s, Phase 2: #{run.phase_2_duration}s\""

# Full research prompt/response
bin/rails runner "run = ProcessingRun.last; puts run.research_prompt.truncate(500)"
```

### Telemetry Rake Tasks

```bash
rake telemetry:verify   # Check if all posts have ProcessingRuns
rake telemetry:backfill # Create ProcessingRuns from existing Post data
rake telemetry:stats    # Show ProcessingRun statistics
```

**Admin UI:** `/admin/processing_runs` — visual dashboard for job runs and outcomes.

### Sentry Daily Loop

1. `rake sentry:issues` — check for unresolved errors
2. Read stack trace, understand root cause
3. Fix the code
4. Re-run affected job (idempotent)
5. Verify fix in Sentry
6. `rake sentry:resolve[ID]`

### X Sync Pipeline

The hourly sync triggers a full content pipeline:

```
XSyncAllJob (hourly)
    ↓
XIngestionJob (per active XAccount)
    ↓
ThreadIngestionService.ingest_tweet_with_context()
  - Creates ContentSources for tweets
  - Fetches thread/quote/repost context
  - Crawls URLs via Firecrawl
  - Downloads media + OCR
  - Creates ContentBundle
    ↓
ContentBundle callbacks (after_create_commit)
  - ClassifyContentJob (channel classification)
  - EvaluatePostWorthinessJob (if @garrytan)
    ↓
EvaluatePostWorthinessJob (if worthy)
    ↓
GeneratePostFromBundleJob
  - PostGenerationService.generate!
  - Creates draft Post with featured image
```

### Managing Active Accounts

Only **active** X accounts are synced. Currently only @garrytan is active:

```bash
# List accounts with status
bin/rails runner "XAccount.pluck(:username, :active).each { |u, a| puts \"#{u}: #{a}\" }"

# Activate/deactivate an account
bin/rails runner "XAccount.find_by(username: 'garrytan').update!(active: true)"
bin/rails runner "XAccount.find_by(username: 'growsf').update!(active: false)"
```

### Manual Sync

```bash
# Sync all active accounts now
bin/rails runner "XSyncAllJob.perform_now"

# Sync specific account with verbose output
bin/rails runner "XIngestionJob.perform_now(XAccount.find_by(username: 'garrytan').id, verbose: true)"
```

### Viewing Scheduled Jobs

```bash
# Check recurring task schedule
bin/rails runner "puts YAML.load_file('config/recurring.yml')['production'].keys"

# Check pending jobs
bin/rails runner "puts SolidQueue::Job.where(finished_at: nil).count"
```

## Email Digests

Personalized weekly email digests generated by AI, reviewed by admin, sent via Resend.

### Admin UI

Manage digests at `/admin/digests`:
1. **Create** — select frequency (weekly) and audience (active/all), optionally add special instructions
2. **Review** — DigestReviewer shows side-by-side markdown editor + live HTML preview per user
3. **Actions** — Approve & Queue, Approve & Send (immediate), Skip, Regenerate (re-run LLM)
4. **Send** — Send All Queued sends all approved emails

### Cron Jobs

| Job | Schedule | Description |
|-----|----------|-------------|
| `ReadingChannelSyncService` | Daily at 2am | Sync reading behavior into channel preferences |
| `DigestGenerationJob` | Saturday 9pm | Generate weekly digest (Garry reviews Sunday morning) |

### Rake Tasks

```bash
# Backfill first names for all users (LLM extraction from display_name)
bin/rails users:backfill_first_names

# Backfill channel preferences from membership applications
bin/rails channels:backfill_users

# Scrape avatars from social connections for users without avatars
bin/rails avatars:scrape
```

### Manual Digest Generation

```bash
# Generate a weekly digest manually (instead of waiting for cron)
bin/rails runner "DigestGenerationService.new.generate!('weekly', 'manual')"

# Generate for all users (including non-active)
bin/rails runner "DigestGenerationService.new.generate!('weekly', 'manual', audience: 'all')"

# Regenerate a specific email
bin/rails runner "DigestEmailGenerationJob.perform_now(DIGEST_EMAIL_ID)"
```

### Digest Pipeline

```
DigestGenerationService.generate!
    ↓
Create DigestRun + DigestEmail per user
    ↓
DigestEmailGenerationJob (per email, bulk queue)
  1. DigestContextBuilder — assemble user context
  2. DigestPromptBuilder — build LLM prompt
  3. DigestWriterService — call Claude Haiku
    ↓
Admin reviews at /admin/digests/:id
    ↓
DigestSendService → DigestMailJob → DigestMailer (Resend)
    ↓
Replies → ResendWebhooksController → ProcessDigestReplyJob
```

### Eval Suite

```bash
# Run digest email evals (real LLM calls, costs money)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/digest_email_eval_test.rb 2>&1 | tee /tmp/digest_eval.txt &

# Single test case
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/digest_email_eval_test.rb -n /active_yimby/ 2>&1 | tee /tmp/digest_eval.txt &
```

## Welcome Emails

Personalized AI-generated welcome emails sent to newly approved members.

### Rake Tasks

```bash
# Generate welcome emails for applied members who don't have one yet (safe, idempotent)
bin/rails welcome:generate

# Regenerate ALL welcome emails for applied members (deletes unsent, re-generates)
bin/rails welcome:regenerate
```

**When to use:**
- `welcome:generate` — After approving new members, or to backfill missing emails
- `welcome:regenerate` — After changing the welcome prompt (regenerates all unsent emails)

**Logs:** `log/welcome_generate.log`, `log/welcome_regenerate.log`

### Admin UI

Manage welcome emails in the Membership Reviewer (`/admin/memberships/review`):
1. **Review** — See applicant info + welcome email preview side-by-side
2. **Generate** — Click "Generate Welcome Email" for applicants without one
3. **Regenerate** — Click regenerate button to re-run LLM for a single applicant
4. **Approve & Send** — Approve membership + send welcome email in one action

### Pipeline

```
WelcomeEmailGenerator.new(user).generate!
    ↓
Find relevant articles via RAG (civic_issues, most_broken, influential_leader)
    ↓
WelcomePromptBuilder — system prompt with voice rules, user essays, articles
    ↓
LlmEmailWriter — Claude call with forced tool use, banned phrase retry
    ↓
UserEmail (email_type: "welcome", status: "generated")
    ↓
Admin approves → UserMailer#welcome → Resend API
```

### Eval Suite

```bash
# Run welcome email evals (real LLM calls, costs money)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/welcome_email_eval_test.rb 2>&1 | tee /tmp/welcome_eval.txt &

# Single test case
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/welcome_email_eval_test.rb -n /ideal_yimby/ 2>&1 | tee /tmp/welcome_eval.txt &
```

## Eval Cache

Cache location: `~/.garryslist_eval_cache/` (shared across workspaces). Cache auto-invalidates when prompt-contributing source files change (checksummed via `PROMPT_SOURCE_FILES` in each runner).

### Rake Tasks

```bash
# Verify all cache entries (JSON validity, version, data presence)
bin/rails eval:cache:verify

# Per-suite file count and disk usage
bin/rails eval:cache:stats

# Compare traced file dependencies against PROMPT_SOURCE_FILES per runner
bin/rails eval:cache:traced_files
```

### Env Vars

| Variable | Purpose |
|----------|---------|
| `EVAL_CACHE=0` | Disable caching for this run (on by default) |
| `EVAL_CACHE_CLEAR=1` | Clear all cached results before running |
| `EVAL_JUDGE_CACHE=0` | Skip cached judge scores (rerun judges fresh) |

## Rake Tasks

### Workspace Management

Each Conductor workspace or Claude Code worktree uses its own database via the `INSTANCE` env var. Databases are named `garryslist_development_{name}` (e.g., `garryslist_development_hongkong`).

```bash
bin/setup-workspace                    # Setup workspace (auto-detects Conductor vs Claude Code worktree)
bin/setup-workspace kolkata            # Setup with specific name
bin/setup-workspace --restore          # Force prod backup restore (even outside worktree)
bin/teardown-workspace                 # Drop all databases for this workspace
bin/teardown-workspace --remove        # Also remove git worktree
bin/rails workspace:selftest           # Verify setup/teardown scripts work
```

**What `bin/setup-workspace` does:**
- Creates `.env` with `INSTANCE=<name>`
- Creates development and test databases
- Runs migrations
- Copies credential keys (walks up directory tree to find sibling workspace keys)
- For Claude Code worktrees: restores latest prod backup, writes `.claude/launch.json` with deterministic port (4000-4999 range, hashed from worktree name)
- Non-interactive backup restore uses `CONFIRM_RESTORE=1` internally

**Claude Code worktrees:** Created by `EnterWorktree` at `.claude/worktrees/<name>`. Run `bin/setup-workspace` after creating a worktree — it auto-detects the worktree context.

### X (Twitter) Sync

**Two main tasks:**
```bash
# INGEST - Fetch and process new tweets
bin/rails x:ingest                              # Since last sync (cron behavior)
bin/rails "x:ingest[2026-01-01]"               # Backfill from date
bin/rails "x:ingest[2026-01-01,2026-01-15]"    # Date range

# REINGEST - Re-process existing posts (SAFE - no deletion!)
bin/rails "x:reingest[2026-01-01]"             # Re-process draft/rejected posts only
bin/rails "x:reingest[2026-01-01,2026-01-15]"  # Date range
```

**Environment flags:**
```bash
# Use cached XPosts (skip X API fetch) - REQUIRES date range
skip_fetch=true bin/rails "x:ingest[2026-01-01]"

# Sequential mode (verbose logging, runs inline)
sequential=true bin/rails "x:ingest[2026-01-01]"
sequential=true bin/rails "x:reingest[2026-01-01]"

# Include published/hidden/archived posts (default: drafts only)
REINGEST_PUBLISHED=1 bin/rails "x:reingest[2026-01-01]"
```

**Utility tasks:**
```bash
bin/rails x:stats    # Show XPost statistics
bin/rails x:test     # Test X API connection
```

**x:ingest pipeline:**
1. **Fetch** - Get tweets from X API (or use cached XPosts with skip_fetch)
2. **Classify** - Batch classification into channels (15 tweets/LLM call)
3. **Process** - For each worthy/unclear tweet, ProcessJob runs:
   - Ingest (ContentSource + bundle creation)
   - Parallel I/O (crawl URLs, OCR images, transcribe videos)
   - Evaluate worthiness
   - Generate draft post

**x:reingest pipeline (same as Admin UI "Reingest" button):**
1. **Process pending** - Create ContentSources from URLs in user_prompt
2. **Discover** - Find missing thread items, quotes from X API
3. **Parallel I/O** - Re-crawl URLs, re-OCR images, re-transcribe videos
4. **Regenerate** - Fresh post content (PRESERVES Post ID and permaslugs!)

**Safety guarantees:**
- x:ingest is idempotent (safe to run multiple times)
- x:reingest NEVER deletes posts - preserves Post IDs for URL stability
- Old x.rake backup at `lib/tasks/x_old.rake`

### News Scan (Story Finder)

Scans the web via Exa API for news articles per channel, then uses Sonnet to cluster results into scored story pitches with editorial briefs. Runs automatically 3x/day via cron, or manually via rake task.

**Rake tasks:**
```bash
# Scan all active channels
bin/rails news:scan

# Scan a single channel (fuzzy name match)
bin/rails "news:scan[Housing]"
bin/rails "news:scan[Housing & YIMBY]"

# Show scan statistics
bin/rails news:status
```

**Kill file:** `touch tmp/.kill.news_scan`

**Pipeline:**
1. **Exa Search** — 20 results per channel, last 3 days, category=news
2. **Dedup** — Skip articles seen in last 7 days
3. **Sonnet Briefing** — For channels with 3+ new articles, cluster into scored story pitches
4. **Auto-dismiss** — Clusters scoring below 40 are auto-dismissed

**Safety:** Idempotent (7-day URL dedup prevents duplicates). Per-channel errors don't abort the scan.

**Cron:** 6am, 12pm, 6pm PT (via `NewsScanJob` in `recurring.yml`)

**Admin UI:** Story Finder tab on channel show (`/admin/channels/:id`) and story show (`/admin/stories/:id`) pages.

### News Bias Analysis (v3)

v3 adds a commentary quality detector alongside the existing news bias detector. Articles are routed through one or both pipelines based on publication `outlet_mode` and per-article content classification.

**Analysis modes:**
| Mode | What runs | When |
|------|-----------|------|
| `news` | News bias detector only | Default for news publications |
| `commentary` | Commentary quality detector only | Publications with `outlet_mode: commentary` (e.g. Garry's List) |
| `dual` | Both detectors | Publications with `outlet_mode: dual`, or auto-escalation from Cat 10 (unlabeled opinion) |

**Full reset + re-analyze (v3 clean slate):**
```bash
bin/rails news_bias:reset              # Nuke all analyses, mentions, queued jobs
bin/rails news_bias:analyze_all        # Queue all articles with v3 routing
```

**Dev mode (10 articles per publication — fast iteration):**
```bash
bin/rails news_bias:reset
DEV_MODE=1 bin/rails news_bias:analyze_all
```

**Other tasks:**
```bash
bin/rails news_bias:reanalyze_v2       # Re-analyze articles missing v2 data (violation_scores)
bin/rails news_bias:analyze_blog_posts # Link + analyze Garry's List blog posts
bin/rails news_bias:resync_blog_posts  # Re-sync blog posts via BlogPostRagService then re-queue
bin/rails news_bias:backfill_mentions  # Backfill figure/entity mentions from sourcing_analysis
bin/rails news_bias:backfill_authors   # Extract missing author bylines from metadata/markdown
bin/rails news_bias:backfill_unworthy  # Convert failed analyses with content errors to unworthy
bin/rails news_bias:regenerate_insights # Queue AI insight generation for publications with 20+ articles
bin/rails news_bias:reclean            # Re-clean articles with truncated clean_content
FORCE=1 bin/rails news_bias:reclean    # Re-clean ALL articles
bin/rails news_bias:preview_clean      # Preview regex cleaner output (read-only)
ID=123 bin/rails news_bias:preview_clean # Inspect a specific article
```

**Eval suites (real LLM calls, costs money):**
```bash
# Content classification (Haiku calls — classifies news vs opinion)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/content_classification_eval_test.rb 2>&1 | tee /tmp/content_class_eval.txt &

# News bias analyzer (Haiku+Sonnet calls)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/news_bias_eval_test.rb 2>&1 | tee /tmp/news_bias_eval.txt &

# Commentary quality analyzer (Haiku+Sonnet calls)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/commentary_eval_test.rb 2>&1 | tee /tmp/commentary_eval.txt &
```

**Publication outlet_mode:** Set in admin at `/admin/publications/:id/edit`. Options: News (default), Commentary only, Dual scan (both).

### Publications Sync
```bash
bin/rails publications:list             # List publications with article counts
bin/rails publications:sync[slug]       # Sync single publication
bin/rails publications:sync_all         # Sync all active publications
bin/rails publications:analyze[slug]    # Preview URL discovery
```

### Content Maintenance
```bash
bin/rails content_sources:canonicalize_urls  # Normalize URLs, merge duplicates
bin/rails content_sources:find_duplicates    # Find potential duplicates
```

### Block List

```bash
# Stats
bin/rails blocklist:stats                  # Account counts, top 10 by followers

# Import from Twitter data export
bin/rails "blocklist:import[path/to/block.js]"

# Hydrate pending accounts with profile data (batch X API lookup)
bin/rails blocklist:hydrate

# Sync from X API (incremental — stops when caught up)
bin/rails blocklist:sync

# Force re-sync all accounts (re-fetches profile data for every account)
FORCE=1 bin/rails blocklist:sync

# Discover new accounts (pages through ALL, skips known, finds gaps)
DISCOVER=1 bin/rails blocklist:sync
```

**Modes explained:**
| Mode | Env var | Behavior |
|------|---------|----------|
| Incremental (default) | — | Stops when a full page is already synced. Fast for catching new blocks. |
| Force | `FORCE=1` | Re-syncs every account (updates profile data). Slow. |
| Discover | `DISCOVER=1` | Skips known accounts (no update), pages through ALL to find ones the data export missed. |

**Rate limits:** X API returns 1000 users/page, 15 requests per 15-min window. A full 43K+ scan takes several rate limit windows. The task auto-waits on rate limits.

**Kill file:** `touch tmp/.kill.blocklist` to stop gracefully.

### Twitter Archive Import

```bash
# Twitter Archive Import (full pipeline)
bin/rails "twitter_archive:import[/path/to/archive]"

# With optional stages
CRAWL_URLS=1 ENRICH_CONTEXT=1 X_API_TIER=pro bin/rails "twitter_archive:import[/path]"

# Individual stages (can run independently)
bin/rails twitter_archive:enrich_context    # Fetch thread context from X API
bin/rails twitter_archive:fetch_quotes      # Fetch quoted tweet content
bin/rails twitter_archive:crawl_urls        # Crawl external URLs via Firecrawl
bin/rails twitter_archive:build_bundles     # Create ContentBundles
bin/rails twitter_archive:export_seeds      # Export to db/seeds/garry_tweets/

# Utilities
bin/rails twitter_archive:preview[/path]    # Stats without importing
bin/rails twitter_archive:verify            # Check import results
bin/rails twitter_archive:cleanup_existing  # Remove non-political tweets (interactive)
FORCE=1 bin/rails twitter_archive:cleanup_existing  # Skip confirmation
```

### Media Import & Processing

```bash
# Import tweet media from archive to S3
bin/rails twitter_archive:import_media      # Upload images/videos to S3
# Log: log/twitter_archive/media_import.log

# Download article featured images (og:image)
bin/rails twitter_archive:download_article_images  # Download og:image from articles
bin/rails twitter_archive:verify_article_images    # Check which articles have images
# Log: log/twitter_archive/article_images.log

# Run OCR on images (extracts text using Claude Vision)
bin/rails twitter_archive:run_ocr           # Extract text from all images
# Log: log/twitter_archive/media_ocr.log

# Regenerate OG image variants (1200x630 JPEG for social sharing)
bin/rails media:backfill_og_variants        # Backfill missing OG variants
FORCE=1 bin/rails media:backfill_og_variants  # Regenerate ALL (delete & recreate)
```

**Media Storage:**
- All media stored in S3 bucket: `garryslist-prod`
- S3 key format: `content_media/{source_id}.{ext}`
- `source_id` is Twitter media_id (tweets) or UUID (articles)
- Stable keys allow seed export/import across machines

### Database

```bash
bin/rails db:seed                    # Load all seeds
bin/rails db:reset                   # Drop, create, migrate, seed
```

### Database Backups

Automated daily backups to S3 with smart retention (7 daily, 3 weekly, 12 monthly).

```bash
bin/rails db:backup:create           # Create backup and upload to S3
bin/rails db:backup:list             # List backups with retention status
bin/rails db:backup:restore[file]    # Download and restore (prompts for confirmation)
bin/rails db:backup:rotate           # Apply retention policy manually
bin/rails db:backup:cron             # Create + rotate (what the scheduled job runs)
bin/rails db:backup:cache:list       # Show locally cached backup files
bin/rails db:backup:cache:clear      # Delete all cached backups
```

**Storage:** `s3://garryslist-prod/db_backups/dev/` or `db_backups/prod/`

**Filename format:** `YYYY-MM-DD-xxxxx.sql` (5-char random suffix)

**Scheduled:** Daily at 3am via `DbBackupJob` (see `config/recurring.yml`)

**Local S3 Cache:** Backup files downloaded from S3 are cached in `~/.garryslist_cache/prod_db_cache/`. When restoring the same backup across multiple worktrees, S3 is only hit once. Uses atomic downloads (`.downloading` → rename) to prevent corruption from interrupted transfers. Cache is shared across all Conductor workspaces/worktrees.

**Restore example:**
```bash
bin/rails db:backup:list                           # Find the backup
bin/rails db:backup:restore[2026-01-31-a3f2x.sql]  # Restore it
```

### Production Database Proxy

Access the production database from your local machine via Fly's managed Postgres proxy.

```bash
bin/rails db:prod:start            # Start proxy in background (port 16380)
bin/rails db:prod:stop             # Stop proxy
bin/rails db:prod:status           # Check if running
bin/rails db:prod:credentials      # Re-fetch and cache credentials
bin/rails db:prod:clear_credentials  # Clear cached credentials
```

**Query production:**
```bash
PROD_DB=1 bin/rails runner "puts User.count"
PROD_DB=1 bin/rails console        # Interactive console (be careful!)
```

**How it works:**
1. `db:prod:start` runs `fly mpg proxy` in the background
2. Credentials are fetched from production and cached locally
3. `PROD_DB=1` tells Rails to connect through the local proxy

**Files:**
- `tmp/pids/prod_db_proxy.pid` - Proxy PID file
- `tmp/.prod_db_url` - Cached credentials (gitignored)

### Gold Standard Seeds (Export/Import)

Export and import all content for reproducible deployments. Includes all objects needed for PostGeneration.

```bash
# SIMPLE: One command does everything (idempotent, safe to run anytime)
bin/rails seeds:full_load
```

This downloads seeds from S3, imports data, re-attaches media/images from S3, and rebuilds RAG embeddings. Run it on a fresh deployment or to restore missing data.

**Individual commands (if needed):**
```bash
# Export current database to db/seeds/*.json
bin/rails seeds:export

# Upload seeds to S3
bin/rails seeds:upload

# Download seeds from S3
bin/rails seeds:download

# Import from db/seeds/*.json
bin/rails seeds:import

# Fix media ID references (if import was done with old seeds)
bin/rails seeds:fix_media_ids

# Re-attach ContentMedia files from S3
bin/rails seeds:attach_media

# Re-attach Post featured images from ContentMedia
bin/rails seeds:attach_images

# Show seed file sizes
bin/rails seeds:stats
```

**What's exported:**
- XAccounts, XPosts (raw tweet data)
- ContentSources (with parent relationships for threads/quotes)
- ContentMedia (with s3_key, extracted_text, visual_description)
- Channels, ContentBundles, ContentBundleItems
- TweetLinks (tweet → article relationships)
- Posts, PostClassifications

**What's NOT exported (regenerate after import):**
- ContentChunks (embeddings) - regenerate with `bin/rails rag:sync`
- Active Storage attachments - re-attached from S3 by `seeds:attach_media` and `seeds:attach_images`

**Typical workflow for new deployment:**
```bash
bin/rails db:create db:migrate db:seed  # Standard setup
bin/rails seeds:full_load               # Does everything else
```

### Video Transcription

Uses **Groq Whisper** (`whisper-large-v3-turbo`) - 228x real-time, $0.04/hour.

```bash
bin/rails transcription:stats          # Estimate cost before running
bin/rails transcription:list           # Show videos needing transcription
bin/rails transcription:all            # Batch transcribe all videos
bin/rails 'transcription:one[ID]'      # Single video for testing
```

### RAG (Embeddings)

```bash
bin/rails rag:sync                  # Idempotent - syncs posts + generates all missing embeddings
bin/rails rag:stats                    # Show RAG statistics
bin/rails 'rag:search[query]'          # Test search
```

`rag:sync` does two things:
1. Syncs all published Posts to RAG (creates ContentSources for them)
2. Generates embeddings for any ContentSource missing chunks

### User Memories

Extract UserMemory records from membership application essays. Memories give the chat system context about who users are, what they care about, and what motivates them civically.

**Automatic extraction:** When a new applicant submits their application, `ApplicantScreeningService` automatically extracts memories from their essays (grew_up, civic_anger_story, most_broken, influential_leader) as the final pipeline step. No manual action needed.

**Backfill existing members:**
```bash
bin/rails memories:backfill_applications    # Extract memories from all existing applications
```

- Processes memberships with status applied/approved/active that have essay data
- Idempotent: skips memberships already extracted (keyed on `source_context: "membership_application:{id}"`)
- Sequential: ~3-4 seconds per user (1 Haiku call + embedding generation)
- Log file: `log/memory_backfill.log`
- Kill file: `touch tmp/.kill.memory_backfill`

**How it works:**
```
Membership essays (4 fields)
    ↓
ApplicationMemoryExtractor
    ↓
Haiku LLM → JSON array of facts
    ↓
UserMemory records (type: "fact", source_context: "membership_application:{id}")
    ↓
Channel linking via Channel.find_for_issue (for issue/politician memories)
```

**Verify memories for a user:**
```bash
bin/rails runner "User.find(ID).memories.where(\"source_context LIKE 'membership_application%'\").each { |m| puts \"[#{m.category}] #{m.content} (#{m.confidence}%)\" }"
```

### Chat Message Classification

Classify unclassified user chat messages into channels via Haiku LLM. Populates `channel_id` and `classified_at` on `chat_messages` for the `/admin/chats` topic heatmap.

```bash
bin/rails chat:classify    # Classify all unclassified user messages
```

- Uses `ChatMessageClassifierService` with Haiku (cheap, fast)
- Log file: `log/chat_classify.log`
- New messages are auto-classified via `ChatMessageClassificationJob` (5-min delayed, cache-deduped)
- Run this once after deploy to backfill existing messages

### Recovery

```bash
bin/rails recovery:status              # Show error counts by type
bin/rails recovery:media               # Retry failed media downloads/OCR
bin/rails recovery:articles            # Retry failed article crawls
bin/rails recovery:bundles             # Recompute completeness
bin/rails recovery:unstick             # Reset items stuck in processing
bin/rails recovery:errors              # Show detailed errors
bin/rails recovery:all                 # Run all recovery tasks
```

### S3 / CloudFront

```bash
bin/rails s3:stats                     # Storage statistics
bin/rails s3:verify                    # Test CloudFront configuration
bin/rails s3:sync                      # Instructions for bucket migration
```

## Email (Resend)

### Delivery

Production uses Resend API (`:resend` delivery method). Development uses `letter_opener` (opens in browser).

**Test with real Resend in development:**
```bash
RESEND_IN_DEV=1 bin/dev
```
All emails redirect to `garry@garryslist.org` with subject prefix `dev debug [PORT] -`.

### Webhook Setup (Production)

1. In [Resend dashboard](https://resend.com/webhooks), create webhook:
   - URL: `https://garryslist.org/webhooks/resend`
   - Events: all (`email.sent`, `email.delivered`, `email.opened`, `email.clicked`, `email.bounced`, `email.complained`, `email.delivery_delayed`)
2. Copy signing secret to credentials: `resend.webhook_secret`
3. Enable open tracking and click tracking on the domain in Resend dashboard

### Webhook Testing (Development)

Simulate events with curl (no signature verification in dev):
```bash
# Sent
curl -X POST http://localhost:3000/webhooks/resend \
  -H "Content-Type: application/json" \
  -d '{"type":"email.sent","data":{"to":["EMAIL"],"email_id":"re_test1","subject":"Test","tags":{"mailer":"TestMailer#test"}}}'

# Bounce
curl -X POST http://localhost:3000/webhooks/resend \
  -H "Content-Type: application/json" \
  -d '{"type":"email.bounced","data":{"to":["EMAIL"],"email_id":"re_test2"}}'
```

### Bounce Management

```bash
# Check if an email is bounced
bin/rails runner "puts EmailEvent.bounced?('user@example.com')"

# Clear a bounce (admin can also do this from the UI)
bin/rails runner "EmailEvent.clear_bounce!('user@example.com', cleared_by: 'admin')"

# List all currently bounced emails
bin/rails runner "puts EmailEvent.currently_bounced_emails(User.pluck(:email_address)).to_a"

# Email stats for a user
bin/rails runner "puts EmailEvent.stats_for('user@example.com').inspect"
```

### Credentials Required

```yaml
resend:
  api_key: re_xxxxx                    # Resend API key (used for sending)
  webhook_secret: whsec_xxx            # Production webhook signing secret
  staging_webhook_secret: whsec_xxx    # Staging webhook signing secret
```

## JavaScript Dependencies (Importmap)

Stimulus controllers use Rails importmap (not esbuild). Pinned packages live in `vendor/javascript/`.

| Package | Purpose | Used by |
|---------|---------|---------|
| `autosize` | Auto-growing textareas | `autoresize_controller.js`, `membership_form_controller.js` |
| `choices.js` | Enhanced select dropdowns | Admin UI |

```bash
bin/importmap pin autosize           # Add or update a package
bin/importmap audit                  # Check for vulnerabilities
```

**Important:** `import "package"` in Stimulus controllers requires an importmap pin. Bare module specifiers don't work in the browser without it (they DO work in Vitest/Node, so tests won't catch a missing pin).

## Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `X_API_TIER` | X API tier for rate limiting | `basic`, `pro` |
| `ENRICH_CONTEXT` | Enable thread enrichment in import | `1` |
| `CRAWL_URLS` | Enable URL crawling in import | `1` |
| `FORCE` | Skip confirmation prompts | `1` |

## Logs

All logs in `log/twitter_archive/`:

| File | Purpose |
|------|---------|
| `progress.json` | Machine-readable progress (check with `cat`) |
| `stage1_filter.log` | LLM classification results |
| `stage1_import.log` | ContentSource creation |
| `stage3_enrich.log` | Thread enrichment |
| `stage3b_quotes.log` | Quote fetching |
| `import_main.log` | Main orchestration |

### Monitoring Long-Running Tasks

```bash
# Watch progress
tail -f log/twitter_archive/stage3_enrich.log

# Check progress JSON
cat log/twitter_archive/progress.json | jq .

# Check remaining items
bin/rails runner "
puts ContentSource.where(source_type: :tweet)
  .where(\"metadata->>'source' LIKE ?\", 'twitter_archive%')
  .where(conversation_id: nil).count
"
```

## Troubleshooting

### X API Rate Limits

**Symptoms:** Log shows "Rate limited. Waiting Xs for window reset..."

**Cause:** Hit the 15-minute rate limit window.

**Solutions:**
1. Wait it out - the code auto-retries after the reset
2. Upgrade tier (`X_API_TIER=pro`) for higher limits:
   - Free: 15 req/15 min
   - Basic ($100/mo): ~100 req/15 min
   - Pro ($5k/mo): ~900 req/15 min

### Import Crashed Mid-Way

**Recovery:**
1. Check progress: `cat log/twitter_archive/progress.json`
2. Just re-run the task - it's idempotent (skips already-processed items)
3. Check `RECOVERY_NOTES.md` in `log/twitter_archive/` or `data_science/garrys_tweets/`

### Foreign Key Errors on Delete

**Symptoms:** `PG::ForeignKeyViolation` when deleting ContentSource

**Cause:** Related records in ContentBundle, ContentBundleItem, or TweetLink

**Solution:** Delete in order:
```ruby
source = ContentSource.find(id)
ContentBundle.where(root_content_source: source).destroy_all
ContentBundleItem.where(content_source: source).destroy_all
TweetLink.where(tweet: source).or(TweetLink.where(linked_content: source)).destroy_all
source.destroy!
```

### LLM Classification Errors

**Symptoms:** Politics filter returning unexpected results

**Debug:**
```bash
# Test classification on sample tweets
bin/rails "twitter_archive:sample_classify[/path/to/archive,20]"
```

**Tune:** Edit `app/services/politics_filter_service.rb` SYSTEM_PROMPT

### Embeddings Not Generated

**Symptoms:** ContentChunks missing or empty embeddings

**Fix:**
```bash
# Rebuild all missing embeddings
bin/rails rag:sync

# Or re-ingest a single source
bin/rails runner "ContentIngestionService.new(ContentSource.find(ID)).ingest"
```

### RAG Diagnostic Logging (RAG_DEBUG)

When `rag:sync` reports sources as "already queued" but no jobs exist, or sources stay unchunked:

```bash
# Run rag:sync with full diagnostic logging
RAG_DEBUG=1 bin/rails rag:sync
```

**What RAG_DEBUG logs at each level:**

| Component | What it logs |
|-----------|-------------|
| `rag:sync` (Step 3) | SolidQueue BulkJob counts by state (ready/claimed/blocked/finished), sample details for first 5 "already queued" sources |
| `ChunkContentJob` | Source state on entry (worthy, raw_content, chunks, content_hash), which code path taken |
| `ContentIngestionService` | Every decision point: blank content, not worthy, unchanged hash, chunk/embed counts, success/failure |

**Diagnosing "already queued" mystery:**
```bash
# Check if BulkJobs exist at all
bin/rails runner "puts SolidQueue::Job.where(class_name: 'BulkJob').where('arguments LIKE ?', '%ChunkContentJob%').count"

# Check for finished-but-not-purged jobs
bin/rails runner "puts SolidQueue::Job.where(class_name: 'BulkJob').where.not(finished_at: nil).count"

# Check sources with nil content_hash (never successfully processed)
bin/rails runner "puts ContentSource.where(garrylist_worthy: true).where.not(raw_content: [nil, '']).where(content_hash: nil).count"
```

**Error propagation:** `ContentIngestionService#ingest` re-raises errors (doesn't swallow them). This means `ChunkContentJob` will be retried by SolidQueue on failure instead of silently succeeding with no chunks.

**EmbeddingService warnings:** Always-on logging when `embed_batch` returns nil or empty results — these indicate data loss (chunks created without searchable embeddings).

### Bundles Not Building Correctly

**Check relationships:**
```ruby
source = ContentSource.find(id)
puts "conversation_id: #{source.conversation_id}"
puts "parent: #{source.parent_content_source_id}"
puts "relationship: #{source.relationship_type}"
puts "tweet_type: #{source.metadata['tweet_type']}"
```

**Rebuild bundles:**
```bash
# Delete existing and rebuild
bin/rails runner "ContentBundle.destroy_all"
bin/rails twitter_archive:build_bundles
```

## API Costs Reference

| Service | Cost | Notes |
|---------|------|-------|
| Anthropic (Claude) | ~$0.003/classification | Politics filtering |
| OpenAI | ~$0.0001/1K tokens | Embeddings |
| X API Basic | $100/month | 100 req/15 min |
| X API Pro | $5,000/month | 900 req/15 min |
| Firecrawl | ~$0.01/page | URL crawling |

## Health Checks

```bash
# Overall content stats
bin/rails twitter_archive:verify

# Check for orphaned records
bin/rails runner "
puts 'Tweets without bundles: ' + ContentSource.where(source_type: :tweet)
  .where.not(id: ContentBundleItem.select(:content_source_id)).count.to_s
puts 'Chunks without sources: ' + ContentChunk.where.not(
  content_source_id: ContentSource.select(:id)).count.to_s
"
```

## Election Data Sources

### Overview

Three external APIs keep election data fresh. All are free/public. The hard problem isn't the HTTP calls — it's knowing when government APIs change, move, or break.

| Source | API | Auth | Cost | Rate Limits | Data Available |
|--------|-----|------|------|-------------|----------------|
| Vote Smart | `api.votesmart.org` | API key (query param) | Free (civic use) | ~1 req/s recommended | Always |
| CA Secretary of State | `api.sos.ca.gov` | None | Free | None documented | During/after elections only |
| SF Elections (SODA) | `data.sfgov.org` | None | Free | 1000 req/hour unauthenticated | Always (historical) |

### Credentials

**Vote Smart:** Register at votesmart.org/share/api, then:
```bash
EDITOR=vim bin/rails credentials:edit
# Add:
# vote_smart:
#   api_key: YOUR_KEY
```

**CA SOS / SF Elections:** No credentials needed.

### Sync Commands

```bash
# Auto-detect mode based on election date proximity
bin/rails election_data:sync

# Force a specific mode
SYNC_MODE=election_day bin/rails election_data:sync

# Kill file to stop gracefully
touch tmp/.kill.election_sync
```

**Sync log:** `log/election_sync.log`

### Sync Modes

Mode is auto-detected from `(election.date - today)`:

| Condition | Mode | Vote Smart | CA SOS | SF Elections |
|-----------|------|------------|--------|--------------|
| No upcoming election | `:idle` | skip | skip | skip |
| > 45 days out | `:normal` | sync | skip | sync |
| 1-45 days out | `:pre_election` | sync | daily | sync |
| Election day | `:election_day` | skip | every 30 min | skip |
| 1-14 days after | `:counting` | skip | every 6 hours | skip |
| > 14 days after | `:certified` | skip | one final sync | skip |

### Fixture Management

Frozen JSON fixtures in `test/fixtures/files/election_api/` capture real API responses for offline testing and schema drift detection.

```bash
# Check if live APIs match stored fixtures (read-only, CI-safe)
bin/rails election_fixtures:check

# Capture fresh fixtures (overwrites existing)
bin/rails election_fixtures:capture              # All sources
bin/rails election_fixtures:capture[vote_smart]  # Single source
bin/rails election_fixtures:capture[ca_sos]
bin/rails election_fixtures:capture[sf_elections]
```

Each source directory has a `CAPTURED.md` with capture date, endpoint URLs, and known quirks.

### API Change Detection

Smoke tests double as schema drift detectors:

```bash
API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb
API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb -n /ca_sos/
API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb -n /sf_elections/
API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb -n /vote_smart/
```

Output shows `[PASS]` or `[API CHANGE DETECTED]` with specific key differences.

**When drift is detected:**
1. Run `bin/rails election_fixtures:capture[source]` to update fixtures
2. Review the diff — is it a new field (harmless) or removed/renamed field (breaking)?
3. Update the service parser if needed
4. Run ingestion tests to verify: `bin/test-lane test/services/{source}_service_test.rb`

### Known API Quirks

**CA Secretary of State:**
- ALL numeric values returned as strings (`"63.5"` not `63.5`) — services cast with `safe_int`/`safe_decimal`
- Data only available during/after elections — returns empty/404 otherwise
- Status endpoint keyed by county name (58 counties + "statewide")
- Timestamps contain HTML entities

**SF Elections SODA:**
- Vote counts are comma-formatted strings (`"158,391"`) — services strip commas
- Percentages are 0-1 fractions (`0.704`) not percentages — services multiply by 100
- Year filtering uses `$where=year='YYYY'` (string column, not date)
- Always include `$limit` param to avoid unbounded queries

**Vote Smart:**
- Deeply nested responses: `bio.candidate.firstName`, `candidateRating.rating[]`
- Error format: `{"error": {"errorMessage": "..."}}`
- 0.5s delay between calls recommended (configurable via `VOTE_SMART_DELAY` env var)
- Some candidates have no ratings (empty array is valid)

### Architecture

Services are **parse-only** — they return structured hashes and never write to DB. `ElectionSyncService` orchestrates the pipeline:

```
Live API → Service.fetch_*() → Parsed hash → ElectionSyncService → ElectionImportService → DB
```

| File | Purpose |
|------|---------|
| `app/services/concerns/http_json_client.rb` | Shared HTTP module (~15 lines) |
| `app/services/vote_smart_service.rb` | Vote Smart API parser |
| `app/services/ca_sos_service.rb` | CA SOS API parser |
| `app/services/sf_elections_service.rb` | SF Elections SODA parser |
| `app/services/election_sync_service.rb` | Orchestrator (calls services → feeds to import) |
| `app/services/sync_mode_resolver.rb` | Auto-detects sync mode from election date |
| `app/services/election_import_service.rb` | DB writes (find_or_create) |
| `lib/tasks/election_data.rake` | Thin rake wrapper for sync |
| `lib/tasks/election_fixtures.rake` | Fixture capture + check |

### When Things Break

1. **API returns empty/error:** Services return nil/empty arrays, don't crash. Check `stats[:errors]` in sync output.
2. **Schema changed:** Run smoke tests → see drift → update fixtures → update parser.
3. **Vote Smart key expired:** Re-register at votesmart.org, update credentials.
4. **CA SOS returns nothing:** Normal between elections. `fetch_status` returns `reporting_pct: nil`.
5. **SODA rate limited:** Increase delay or add app token (free registration at data.sfgov.org).
