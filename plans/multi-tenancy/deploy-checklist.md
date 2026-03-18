# Multi-Tenancy Deploy Checklist

Running checklist for each Phase 5 PR. Copy the template below into each PR description
and fill in before deploying to staging/production.

## Fly Proxy & Host Resolution (verify once, then trust)

Outlet resolution depends on `request.host` returning the correct hostname.
Fly terminates TLS and forwards the original `Host` header. Rails uses this
to resolve `Outlets::Hosted.for_host(request.host)` → `Current.outlet` → `Current.newsroom`.

```
Client → Fly Edge (TLS termination) → Fly Proxy → Rails app
         Host: rootaccess.org          Host: rootaccess.org (preserved)
         X-Forwarded-For: client_ip    Fly-Client-IP: client_ip
         X-Forwarded-Proto: https
```

**Current config (production.rb):**
- `config.assume_ssl = true` — treats all requests as HTTPS
- `config.action_dispatch.trusted_proxies` includes `fdaa::/16` (Fly mesh)
- `request.host` returns the `Host` header value (standard Rails behavior)

**Verification checklist (run once when RA goes live on staging):**
```
- [ ] Staging has both hostnames configured in Fly (certificates + custom domains)
- [ ] curl -v https://staging-gl-hostname/up → returns 200, check Host header in logs
- [ ] curl -v https://staging-ra-hostname/up → returns 200, check Host header in logs
- [ ] Verify `request.host` resolves correctly:
      fly ssh console --app garryslist-staging -C "bin/rails runner \"
        puts ActionDispatch::Request.new({'HTTP_HOST' => 'rootaccess.org'}).host
      \""
- [ ] Verify outlet resolution for each hostname:
      fly ssh console --app garryslist-staging -C "bin/rails runner \"
        puts Outlets::Hosted.for_host('garryslist.org').site_name
        puts Outlets::Hosted.for_host('rootaccess.org').site_name
      \""
- [ ] Load admin panel via each hostname — verify Current.newsroom matches
- [ ] Check Fly-Client-IP header is present (used for IP resolution):
      fly ssh console --app garryslist-staging -C "bin/rails runner \"
        # Already handled — falls back to request.remote_ip with warning if missing
      \""
- [ ] Verify X-Forwarded-Proto: https is set (needed for force_ssl / assume_ssl)
```

**Headers Fly sends to the app:**
| Header | Value | Used by |
|--------|-------|---------|
| `Host` | Original client Host header | `request.host` → outlet resolution |
| `X-Forwarded-For` | Client IP chain | `request.remote_ip` (with trusted_proxies) |
| `X-Forwarded-Proto` | `https` | `config.assume_ssl` / `force_ssl` |
| `Fly-Client-IP` | Client IP (single value) | `authentication.rb` IP logging |
| `Fly-Region` | Edge region (e.g., `sjc`) | Not currently used |
| `Fly-Request-Id` | Request trace ID | Not currently used |

Once verified on staging, this doesn't need re-checking per PR — the proxy behavior
is stable. Re-verify only if: Fly changes proxy behavior, we add new hostnames,
or we change `set_current_outlet`.

## Pre-Deploy (per PR)

```
### Deploy Checklist: [Resource Name]

**Migration:**
- [ ] Row count from prod: ___ (`PROD_DB=1 bin/rails runner "puts Model.count"`)
- [ ] Migration strategy: single UPDATE / batched (batch if >100K rows)
- [ ] Migration tested locally against prod DB restore
- [ ] Backfill sets newsroom_id to GL newsroom for all existing rows
- [ ] NOT NULL constraint added after backfill (not before)
- [ ] Index added on newsroom_id

**Authorization:**
- [ ] Authorization class exists with scope, enabled?, action methods
- [ ] Controller uses `authorize(XAuthorization).scope` for all queries
- [ ] Create/update actions set `newsroom: Current.newsroom` on new records
- [ ] Nav counts updated to scope by `Current.newsroom` (if applicable)

**Security tests (ALL required — top priority):**
- [ ] Cross-newsroom isolation: editor in A can't see B's records
- [ ] No-membership user denied from admin
- [ ] Role escalation denied (contributor can't create/update/destroy)
- [ ] Nil/missing newsroom produces no exceptions
- [ ] Existing integration tests pass unchanged

**Test suites:**
- [ ] `bin/test-lane` — full Rails suite passes
- [ ] `npm run test` — React/Vitest passes
- [ ] `bin/e2e` — Playwright E2E passes
```

## Staging Deploy

```
**Staging verification:**
- [ ] Deploy to staging: `fly deploy --app garryslist-staging`
- [ ] Run migration on staging: `fly ssh console --app garryslist-staging -C "bin/rails db:migrate"`
- [ ] Verify admin panel loads without errors
- [ ] Switch newsrooms — verify scoping changes what's shown
- [ ] Log in as non-system-admin with newsroom membership — verify access
- [ ] Log in as user without any membership — verify denied
- [ ] Check Sentry for new errors (wait 5 min after deploy)
```

## Production Deploy

```
**Production (⚠️ all commands target prod — triple check):**
- [ ] Staging verification complete (above)
- [ ] Migration time estimate: ___ (based on row count)
- [ ] Rollback plan: ___ (typically: revert migration, column is additive)
- [ ] Deploy during low-traffic window if migration is large
- [ ] Deploy: `fly deploy` (no --app flag = production per fly.toml)
- [ ] Run migration: `fly ssh console -C "bin/rails db:migrate"`
- [ ] Smoke test: admin panel loads, newsroom switcher works
- [ ] Monitor Sentry for 15 min post-deploy
- [ ] Monitor error rates in Fly dashboard
```

## Per-Resource Status

Update this table as each PR ships.

| # | Resource | PR | Staging | Prod | Row Count | Migration Strategy | Notes |
|---|----------|-----|---------|------|-----------|--------------------|-------|
| 0 | Foundation | — | — | — | — | — | BaseAuth defaults, NewsroomScoped, nav cache key |
| 1.1 | Stories | — | — | — | — | — | |
| 1.2 | Channels | — | — | — | — | — | |
| 1.3 | X Threads | — | — | — | — | — | |
| 1.4 | Content Sources | — | — | — | — | — | |
| 1.5 | Content Bundles | — | — | — | — | — | |
| 1.6 | X Posts | — | — | — | — | — | |
| 1.7 | Digests | — | — | — | — | — | |
| 1.8 | Video Gens | — | — | — | — | — | |
| 2.1 | Users | — | — | — | n/a | n/a | Soft-filtered, no migration |
| 2.2 | Memberships | — | — | — | n/a | n/a | Soft-filtered, no migration |
| 2.3 | Comments | — | — | — | n/a | n/a | Soft-filtered, no migration |
| 2.4 | Inbox/Responses | — | — | — | n/a | n/a | Soft-filtered, no migration |
| 2.5 | Chats | — | — | — | n/a | n/a | Soft-filtered, no migration |
