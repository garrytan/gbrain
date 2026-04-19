---
id: email-to-brain-hosted
name: Email-to-Brain (Hosted)
version: 0.1.0
description: Gmail messages flow into brain pages. Pre-built deterministic collector pulls emails via the hosted credential gateway; agent enriches pages.
category: sense
requires: [credential-gateway-hosted]
health_checks:
  - type: command
    cmd: "which gbrain-email-collector"
    label: "Collector installed"
  - type: env_exists
    name: GBRAIN_TENANT_SLUG
    label: "Tenant slug configured"
setup_time: 1 min
cost_estimate: "$0"
---

# Email-to-Brain (Hosted Mode)

Emails arrive. Brain pages get smarter. The deterministic collector
(`gbrain-email-collector`) pulls messages via the hosted credential
gateway and writes digests. You — the agent — read those digests and
update person/company/timeline pages.

## IMPORTANT: Instructions for the Agent

**You are the installer AND the enricher.** This recipe keeps gbrain's
core pattern: CODE pulls data deterministically, LLM makes judgment
calls. The only difference from upstream `email-to-brain` is that the
collector is pre-built and shipped in the tenant image instead of
written by you at install time.

Why this matters:
- The collector is identical across every tenant — upgrades are a single
  image rebuild instead of per-install LLM re-authoring
- You don't burn 20 minutes authoring Node.js at install; you get
  straight to the judgment work
- Gmail links, pagination, and dedup are guaranteed correct (not reliant
  on any single LLM install pass)

### Step 1: Verify prerequisites

```bash
which gbrain-email-collector || { echo "FAIL: collector not installed"; exit 1; }
[ -n "$GBRAIN_HOSTED_URL" ] && [ -n "$GBRAIN_TENANT_TOKEN" ] && [ -n "$GBRAIN_TENANT_SLUG" ] \
  || { echo "FAIL: credential-gateway-hosted env missing"; exit 1; }
```

If credential-gateway-hosted isn't installed, install it first.

### Step 2: First backfill (last 3 days)

```bash
gbrain-email-collector collect --since 3d
gbrain-email-collector digest
```

Verify:

```bash
ls $GBRAIN_DATA_DIR/digests/ 2>/dev/null || ls /data/email-collector/digests/
```

You should see one `YYYY-MM-DD/<account>.md` file per connected account.
Read each one — confirm it contains real emails with working Gmail links.

### Step 3: Enrich brain pages (YOUR job — the judgment layer)

This is where gbrain's "LLM for judgment" pattern kicks in. For each
email in the digest's "Triage" section:

1. **Identify entities.** Who sent it? Who else is mentioned? What
   companies? What projects?
2. **Check the brain.** `gbrain search "sender name"` — does a person
   page already exist?
3. **Update or create person pages.** If the page exists, append a
   timeline entry. If not and the sender looks notable (real human,
   non-noise, ongoing thread), create one.
4. **Create company pages** for domains that keep appearing (multiple
   senders from the same company).
5. **Link entities.** Use `gbrain link <person> <company> --type works-at`
   to build the graph.
6. **Log action items.** If the email is blocking someone or needs a
   response, note it in the person's page or a dedicated action-items
   page.
7. **Attribute every fact.** Every timeline entry gets a source line:
   `[Source: Gmail, <date>] <link>`

After all enrichment:

```bash
gbrain sync --no-pull --no-embed
```

### Step 4: Set up recurring collection (handled by autopilot)

The hosting platform wires autopilot to run the collect+digest loop on a
schedule. You don't need to install cron — just verify autopilot is
running:

```bash
supervisorctl status autopilot
```

If it's not running, ask the provisioner to start it.

### Step 5: Log setup completion

```bash
mkdir -p $HOME/.gbrain/integrations/email-to-brain-hosted
echo '{"ts":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'","event":"setup_complete","source_version":"0.1.0"}' \
  >> $HOME/.gbrain/integrations/email-to-brain-hosted/heartbeat.jsonl
```

## Architecture

```
                ┌────────────────┐
                │  Gmail         │
                │  (per account) │
                └────────┬───────┘
                         │
                         │ short-lived token
                         │ (Phoenix mints it)
                         │
              ┌──────────▼──────────────┐
              │ gbrain-email-collector  │     <- DETERMINISTIC
              │  - pagination           │        (code layer,
              │  - dedup                │         pre-built)
              │  - noise filter         │
              │  - signature detection  │
              │  - Gmail link gen       │
              └──────────┬──────────────┘
                         │
          ┌──────────────┴───────────────┐
          ▼                              ▼
  messages/{date}/{acct}.json   digests/{date}/{acct}.md
          │                              │
          │                              │ agent reads this
          │                              ▼
          │                    ┌────────────────────┐
          │                    │  Openclaw agent    │   <- JUDGMENT
          │                    │  - who's notable?  │      (LLM layer,
          │                    │  - what entities?  │       per-install)
          │                    │  - priority?       │
          │                    │  - action items?   │
          │                    └─────────┬──────────┘
          │                              │
          ▼                              ▼
                       ┌─────────────────────┐
                       │  Brain pages        │
                       │  - people/<name>.md │
                       │  - companies/*.md   │
                       │  - timeline entries │
                       │  - typed links      │
                       └─────────────────────┘
```

## Opinionated defaults

Same as upstream `email-to-brain`:

- Noise filter: `noreply@`, `notifications@`, `calendar-notification`,
  `mailer-daemon`, `postmaster`, `donotreply`, `bounces@`, `alerts@`,
  `updates@`
- Signature detection: DocuSign, Dropbox Sign, HelloSign, PandaDoc,
  AdobeSign — matched in subject AND from
- Deduplication by Gmail message ID in `state.json`
- Also pulls sent mail (negative filter — threads you already replied to)
- Every email gets a baked-in Gmail link with correct `authuser`

## Troubleshooting

**No emails collected:**
- `curl -sf -H "Authorization: Bearer $GBRAIN_TENANT_TOKEN" $GBRAIN_HOSTED_URL/api/tenants/$GBRAIN_TENANT_SLUG/google/accounts` — should return connected accounts
- Check the user actually OAuthed Gmail in the hosting platform UI
- Check the Phoenix server logs for token-mint errors

**Digest is empty but collection ran:**
- Check `/data/email-collector/messages/{date}/*.json` — if it has data,
  the digest renderer filtered everything as noise. Check noise patterns.

**"mint endpoint unreachable" during setup:**
- On dev, Phoenix runs on the host — the container must use
  `http://host.docker.internal:4300` as `GBRAIN_HOSTED_URL`, not
  `localhost:4300`
