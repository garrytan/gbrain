# Environment Setup

**Purpose:** One-time staging/production environment setup and external service configuration.
**When to read:** Before setting up staging, configuring OAuth providers (Google/X/LinkedIn), external API keys, or DNS.
**Last updated:** 2026-02-22

> This is the authoritative source for environment setup. CLAUDE.md links here.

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
| Credentials | production.yml.enc | Symlink -> production.yml.enc (same API keys) |
| Sentry | environment: production | environment: staging |
| VM | performance-2x, 4GB | shared-cpu-1x, 2GB |
| Machines | 2 web, 1 worker | 1 web, 1 worker |

### Staging Access Control

Staging is admin-only. `Outlets::GarrysList#gate` returns `Outlets::Gates::AdminOnly` in the staging branch of its `case Rails.env` (production returns `nil` — fully open). Anonymous visitors are redirected to the login page; authenticated non-admins see 403; admins pass through. Each outlet declares its gate explicitly per-env — there is no inherited default on `Outlets::Hosted`.

**For humans:** sign in normally at `https://garryslist.dev/sessions/new` (Google OAuth or magic-link email — same as production). Whichever User record carries `admin: true` gets in. There is no shared password.

**For agents and headless browsers:** mint a 30-min `:agent_session` token on the Fly machine and redeem it at `/agents/login`. The one-call helper:

```bash
bin/gl staging-url /posts        # → https://garryslist.dev/agents/login?token=...&return_to=/posts
```

Navigate (curl, Playwright, gstack, /browse) — the redeem sets a 30-min signed `agent_pass` cookie that bypasses the gate and 303s to the path. **The cookie does NOT log you in.** Admin and member pages still require their normal sign-in (Google OAuth, magic-link, password). The agent flow is exactly "let me reach the staging site at all," nothing more. See [docs/OUTLETS.md#gate-strategies](OUTLETS.md#gate-strategies) for the full set of gate classes available.

**Per-outlet gates** (e.g. RootAccess's production wall) are configured in each outlet's `gate` method. Available strategies live in `app/outlets/gates/`:

- `Outlets::Gates::AdminOnly` — strong gate, requires `User#admin?`
- `Outlets::Gates::EmailAllowlist` — strong gate, allowlists by exact email or `@`-suffix domain (auth-method-agnostic — leans on `email_address` set by your existing Google OAuth / magic-link flows)
- `Outlets::Gates::SharedPassword` — weak gate, single shared code (current Root Access wall)

For non-`SharedPassword` gates, anonymous visitors are bounced to `/sessions/new` where they pick Google / magic-link / password — no parallel auth flow.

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
#    Dashboard -> Managed Postgres -> cluster -> Extensions -> toggle on "vector"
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
1. Go to Fly dashboard -> Managed Postgres -> your cluster -> **Extensions** tab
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
#    Go to Fly dashboard -> Managed Postgres -> cluster -> Extensions -> toggle on "vector"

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
| CNAME | `@` (or root) | `garryslist.dev` | Points domain to Fly.io staging app |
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

## External Services Setup

After deploying staging, configure these external services. All callback URLs use the staging domain (`garryslist.dev`). Production uses `garryslist.org`.

### Google OAuth (Sign-in)

1. Go to [Google Cloud Console](https://console.cloud.google.com/) -> **APIs & Services** -> **Credentials**
2. Select your OAuth 2.0 Client ID (or create one: **Create Credentials** -> **OAuth client ID** -> **Web application**)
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

**Route:** `GET /auth/google` -> `GET /auth/google/callback`

### Google Maps API (Address Autocomplete)

1. Go to [Google Cloud Console](https://console.cloud.google.com/) -> **APIs & Services** -> **Library**
2. Enable these APIs:
   - **Maps JavaScript API** (frontend autocomplete)
   - **Geocoding API** (backend address lookup)
   - **Places API** (address autocomplete suggestions)
3. Go to **Credentials** -> **Create Credentials** -> **API key**
4. Restrict the key:
   - **Application restrictions:** HTTP referrers
   - **Website restrictions:** `https://garryslist.dev/*`, `https://garryslist.org/*`, `http://localhost:3000/*`
   - **API restrictions:** Maps JavaScript API, Geocoding API, Places API
5. Store in Rails credentials:
   ```yaml
   google:
     maps_api_key: "AIzaSy-xxxx"
   ```

### X/Twitter OAuth 2.0 (Social Verification)

1. Go to [X Developer Portal](https://developer.x.com/en/portal/dashboard)
2. Select your project/app (or create one)
3. Go to **Settings** -> **User authentication settings** -> **Set up**
4. Configure:
   - **App permissions:** Read
   - **Type of App:** Web App, Automated App or Bot
   - **Callback URI / Redirect URL:**
     - `https://garryslist.dev/auth/x/callback` (staging)
     - `https://garryslist.org/auth/x/callback` (production)
     - `http://localhost:3000/auth/x/callback` (development)
   - **Website URL:** `https://garryslist.org`
5. Go to **Keys and tokens** -> **OAuth 2.0 Client ID and Client Secret**
6. Store in Rails credentials:
   ```yaml
   x:
     oauth_client_id: "xxxx"
     oauth_client_secret: "xxxx"
     bearer_token: "xxxx"   # Also needed for X API v2 data fetching
   ```

**Route:** `GET /auth/x` -> `GET /auth/x/callback`
**Auth method:** OAuth 2.0 with PKCE (S256)

### LinkedIn OAuth 2.0 (Social Verification)

1. Go to [LinkedIn Developer Portal](https://www.linkedin.com/developers/apps)
2. Select your app (or create one: **Create app**)
3. Go to **Auth** tab
4. Under **OAuth 2.0 settings** -> **Authorized redirect URLs for your app**, add:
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

**Route:** `GET /auth/linkedin` -> `GET /auth/linkedin/callback`
**Scopes:** `openid profile email r_verify r_profile_basicinfo`

### Resend (Email Delivery)

All outbound email sends from purpose-specific subdomains (not the root domain). Each subdomain isolates sender reputation so spam complaints on marketing emails don't affect transactional delivery.

| Subdomain | Category | Mailers | From address |
|-----------|----------|---------|-------------|
| `mail.garryslist.org` | Transactional | MagicLinkMailer, PasswordsMailer | `hello@mail.*` |
| `news.garryslist.org` | Marketing | DigestMailer | `garry@news.*` |
| `events.garryslist.org` | Events | EventMailer | `garry@events.*` |
| `notify.garryslist.org` | Notifications | UserMailer, AdminMailer, CommentMailer | `hello@notify.*` |

Staging uses equivalent `.dev` subdomains (`mail.garryslist.dev`, `news.garryslist.dev`, etc.). All recipients are still redirected to `garry@garryslist.org` by `StagingRedirectInterceptor`.

**Production subdomain setup:**

For each of the 4 sending subdomains (`mail.garryslist.org`, `news.garryslist.org`, `events.garryslist.org`, `notify.garryslist.org`):

1. Go to [Resend Dashboard](https://resend.com/domains) -> **Domains** -> **Add Domain**
2. Enter the subdomain (e.g. `mail.garryslist.org`)
3. Add the DNS records Resend provides for each subdomain:

| Type | Name | Value | Purpose |
|------|------|-------|---------|
| TXT | `mail` (or `news`, `events`, `notify`) | `v=spf1 include:resend.dev ~all` | SPF — authorizes Resend to send from subdomain |
| CNAME | `resend._domainkey.mail` | *(value from Resend dashboard)* | DKIM signing |
| CNAME | `r2._domainkey.mail` | *(value from Resend dashboard)* | DKIM signing (second key) |
| TXT | `_dmarc.mail` | `v=DMARC1; p=quarantine;` | DMARC policy (quarantine) |

4. Repeat for all 4 subdomains
5. Click **Verify** for each in Resend dashboard (may take a few minutes for DNS propagation)

**Root domain (`garryslist.org`) no longer sends email.** Keep existing SPF/DKIM/DMARC records on the root domain for Google Workspace, but no new outbound mail routes through it.

**Verify all subdomains:** Run `rake resend:debug` to confirm all 4 subdomains show as verified in Resend.
5. Store in Rails credentials:
   ```yaml
   resend:
     api_key: "re_xxxx"
     webhook_secret: "whsec_xxxx"
   ```

**Webhook setup (for email tracking: delivered/opened/bounced):**

You need **separate webhook endpoints** for production and staging because Resend signs each endpoint with a unique secret.

**Production webhook:**
1. Go to [Resend Dashboard](https://resend.com/webhooks) -> **Webhooks** -> **Add Webhook**
2. **Endpoint URL:** `https://garryslist.org/webhooks/resend`
3. **Events:** Select all: `email.sent`, `email.delivered`, `email.opened`, `email.clicked`, `email.bounced`, `email.complained`, `email.received`
4. Copy the **signing secret** -> store as `resend.webhook_secret` in credentials

**Staging webhook:**
1. Go to [Resend Dashboard](https://resend.com/webhooks) -> **Webhooks** -> **Add Webhook**
2. **Endpoint URL:** `https://garryslist.dev/webhooks/resend`
3. **Events:** Same as production (all events)
4. Copy the **signing secret** -> store as `resend.staging_webhook_secret` in credentials (the controller automatically uses this in staging env)

**Inbound reply domain (for email replies):**

Resend sends ALL `email.received` events to ALL webhook endpoints. The controller filters by reply domain so each environment only processes its own replies.

- **Production:** replies to `email-{id}@reply.garryslist.org` (already set up)
- **Staging:** replies to `email-{id}@reply.garryslist.dev` (needs setup below)

**Staging inbound setup (`reply.garryslist.dev`):**
1. Go to [Resend Dashboard](https://resend.com/domains) -> **Domains** -> **Add Domain**
2. Add `reply.garryslist.dev` as an inbound domain
3. Add **MX record** for `reply.garryslist.dev` in your DNS:

| Type | Name | Value | Priority |
|------|------|-------|----------|
| MX | `reply.garryslist.dev` | *(from Resend dashboard, e.g. `feedback-smtp.us-east-1.amazonses.com`)* | 10 |

4. Verify in Resend dashboard

**Note:** Staging emails are all redirected to `hello+staging@garryslist.org` by the `StagingRedirectInterceptor`, but the reply-to address uses `reply.garryslist.dev` so replies route back to the staging webhook.

**Staging subdomain setup (garryslist.dev):**

Same process as production, but for `.dev` subdomains: `mail.garryslist.dev`, `news.garryslist.dev`, `events.garryslist.dev`, `notify.garryslist.dev`.

For each subdomain, add DNS records to garryslist.dev:

| Type | Name | Value |
|------|------|-------|
| TXT | `mail` (or `news`, `events`, `notify`) | `v=spf1 include:resend.dev ~all` |
| CNAME | `resend._domainkey.mail` | *(from Resend dashboard)* |
| CNAME | `r2._domainkey.mail` | *(from Resend dashboard)* |
| TXT | `_dmarc.mail` | `v=DMARC1; p=quarantine;` |

Verify all 4 in Resend dashboard.

## Credentials Summary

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

## OAuth Callback URL Quick Reference

| Provider | Staging | Production |
|----------|---------|------------|
| Google | `https://garryslist.dev/auth/google/callback` | `https://garryslist.org/auth/google/callback` |
| X/Twitter | `https://garryslist.dev/auth/x/callback` | `https://garryslist.org/auth/x/callback` |
| LinkedIn | `https://garryslist.dev/auth/linkedin/callback` | `https://garryslist.org/auth/linkedin/callback` |
