---
id: credential-gateway-hosted
name: Credential Gateway (Hosted)
version: 0.1.0
description: Hosted-mode Google credential gateway. Tenant containers call the Phoenix control plane to mint short-lived access tokens instead of handling OAuth themselves.
category: infra
secrets:
  - name: GBRAIN_HOSTED_URL
    description: Phoenix control-plane URL (injected by provisioner)
    where: set by GBrain.Workers.ProvisionJob at container boot
  - name: GBRAIN_TENANT_TOKEN
    description: Per-tenant bearer token (injected by provisioner)
    where: set by GBrain.Workers.ProvisionJob from tenants.mcp_token_encrypted
  - name: GBRAIN_TENANT_SLUG
    description: Tenant slug (injected by provisioner)
    where: set by GBrain.Workers.ProvisionJob from the tenant row
health_checks:
  - type: env_exists
    name: GBRAIN_HOSTED_URL
    label: "Hosted URL configured"
  - type: env_exists
    name: GBRAIN_TENANT_TOKEN
    label: "Tenant token configured"
  - type: env_exists
    name: GBRAIN_TENANT_SLUG
    label: "Tenant slug configured"
setup_time: 0 min (pre-configured by hosting platform)
cost_estimate: "$0"
---

# Credential Gateway (Hosted Mode)

Gmail / Calendar / Drive access without OAuth dance, browser popups, or
ClawVisor signup. The hosting platform handles OAuth once at signup and
mints short-lived access tokens on demand via its control plane.

## IMPORTANT: Instructions for the Agent

**You are the installer.** This recipe is for tenant containers running
under a hosting platform (gbrain-hosted). Setup is minimal — the platform
has already done the hard work.

### Step 1: Verify env

The provisioner sets these at container boot:

- `GBRAIN_HOSTED_URL` — where to call for tokens
- `GBRAIN_TENANT_TOKEN` — this tenant's bearer
- `GBRAIN_TENANT_SLUG` — this tenant's slug

If any are missing, STOP. The provisioner should have set them. Report
back: "Credential gateway cannot activate — missing env from provisioner."

```bash
[ -n "$GBRAIN_HOSTED_URL" ] && [ -n "$GBRAIN_TENANT_TOKEN" ] && [ -n "$GBRAIN_TENANT_SLUG" ] \
  && echo "PASS: hosted credentials configured" \
  || echo "FAIL: provisioner did not supply hosted env"
```

### Step 2: Verify the Phoenix endpoint is reachable

```bash
curl -sf -H "Authorization: Bearer $GBRAIN_TENANT_TOKEN" \
  "$GBRAIN_HOSTED_URL/api/tenants/$GBRAIN_TENANT_SLUG/google/accounts" \
  && echo "PASS: mint endpoint reachable" \
  || echo "FAIL: mint endpoint unreachable or auth rejected"
```

The response is JSON: `{"accounts": ["a@example.com", "b@example.com"]}`.

### Step 3: Log setup completion

```bash
mkdir -p $HOME/.gbrain/integrations/credential-gateway-hosted
echo '{"ts":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'","event":"setup_complete","source_version":"0.1.0"}' \
  >> $HOME/.gbrain/integrations/credential-gateway-hosted/heartbeat.jsonl
```

## How it works

```
tenant container                             phoenix control plane
─────────────────                            ─────────────────────
email collector needs Gmail token
  │
  ├── GET /api/tenants/:slug/google/access-token?account=EMAIL
  │   Authorization: Bearer $GBRAIN_TENANT_TOKEN
  │                                          │
  │                                          ├─ validate bearer
  │                                          ├─ look up user refresh_token
  │                                          ├─ POST google oauth2 /token
  │                                          └─ return access_token (1hr)
  │◄─────────────────────────────────────────┘
  │
  └── use access_token to call gmail.googleapis.com
```

## What other recipes use this

- `email-to-harness-hosted` — calls `getAccounts()` and `getAccessToken(email)`
  via the shipped `gbrain-email-collector` binary
- Future: `calendar-to-brain-hosted`, `drive-to-brain-hosted` (same pattern)

## Why hosted mode exists

The upstream `credential-gateway` recipe asks the installing agent to walk
the user through Google Cloud Console, OAuth consent screens, or ClawVisor
signup. None of that can happen inside a headless container running for a
non-technical user who already OAuthed via the hosting platform's web UI.

Hosted mode acknowledges that the OAuth dance **already happened** (in
Phoenix, at signup) and just gives the container a way to use those
existing tokens safely — without ever shipping `client_secret` or refresh
tokens into the tenant container itself.
