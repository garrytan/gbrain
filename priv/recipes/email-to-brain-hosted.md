---
id: email-to-brain-hosted
name: Email-to-Brain (Hosted)
version: 0.2.0
description: Pull Gmail into the brain as person/company pages. One-time backfill followed by a recurring collector loop the agent schedules via supervisord.
category: sense
triggers:
  - "install email-to-brain"
  - "start email ingestion"
  - "pull my emails"
  - "ingest my email"
  - "sync my gmail"
  - "remember people from email"
requires:
  - credential-gateway-hosted (already installed at boot — Phoenix provides the tokens)
setup_time: 1 min (plus ~1-5 min for the backfill to finish)
cost_estimate: "$0 collection, ~$0.30–1 per 30 days of email for the enrichment pass"
---

# Email-to-Brain (Hosted Mode)

**Purpose.** Turn the user's Gmail into a living brain. Backfill the last few months, then keep pulling new mail on a schedule. For each real human the user corresponds with, create a person page in the brain with a timeline of their emails (Gmail deep links included).

**This file is written FOR YOU, the agent inside the tenant container.** Read it top to bottom, then execute the steps. Don't skip steps. Confirm with the user at the checkpoints marked **ASK USER**.

## The split you need to understand

Two layers, two different actors:

- **CODE pulls data deterministically.** `gbrain-email-collector` is a pre-built Node binary already installed in this container. You don't write it. You just invoke it. It calls Phoenix to mint a Google access token, hits Gmail, writes messages + digests to `/data/email-collector/`.
- **YOU make judgment calls.** Read the digests. Decide which senders are real humans. Create or update person/company pages via the gbrain MCP. This is where you matter.

Don't blur the layers. Don't try to fetch Gmail directly — use the collector. Don't ask the collector to decide who's important — that's your job.

## Step 1 — verify prerequisites

Run these and confirm all pass:

```bash
which gbrain-email-collector >/dev/null && echo "collector: OK" || echo "collector: MISSING"
[ -n "$GBRAIN_HOSTED_URL" ]   && echo "hosted url: OK"   || echo "hosted url: MISSING"
[ -n "$GBRAIN_TENANT_TOKEN" ] && echo "tenant token: OK" || echo "tenant token: MISSING"
[ -n "$GBRAIN_TENANT_SLUG" ]  && echo "tenant slug: OK"  || echo "tenant slug: MISSING"
```

If any say MISSING, stop. Tell the user: "The platform hasn't wired credentials into this container yet. Ask whoever provisioned it to check `GBRAIN_HOSTED_URL`, `GBRAIN_TENANT_TOKEN`, `GBRAIN_TENANT_SLUG`." Do NOT proceed.

If all pass, confirm Phoenix is reachable:

```bash
curl -sf -H "Authorization: Bearer $GBRAIN_TENANT_TOKEN" \
  "$GBRAIN_HOSTED_URL/api/tenants/$GBRAIN_TENANT_SLUG/google/accounts"
```

Expect JSON like `{"accounts":["user@example.com"]}`. If it returns `{"error":"unauthorized"}` or HTML, stop and tell the user the platform side isn't ready yet.

## Step 2 — ASK USER — scope

Ask, in chat, in your own words:

> "How far back should I pull your email, and how often should I check for new messages going forward? Sensible defaults are **3 months back** and **every 30 minutes** — say the word and I'll use those, or give me your own numbers."

Acceptable values: `Nd`, `Nm`, `Ny` for the backfill window (so `3m` = 3 months). For the check interval use seconds (`1800` = 30 min). Save the user's answers — you'll need them again in Step 4.

## Step 3 — first-run backfill

Run the collector with the backfill window the user picked (default `3m`):

```bash
gbrain-email-collector collect --since 3m
gbrain-email-collector digest
```

Verify that per-day folders got created:

```bash
ls /data/email-collector/digests/
```

You should see one `YYYY-MM-DD` folder per day that had messages. If you see zero folders, investigate: maybe the user has no mail in that window, or the token mint failed (check the collector's stderr).

**Tell the user** how many days of messages landed and roughly how many messages total (count the lines in a couple of the digest files to eyeball it). Don't proceed to enrichment until they've acknowledged — a big backfill is going to cost LLM tokens and they should know that's about to happen.

## Step 4 — enrichment pass (the judgment layer, your job)

**This is what you were designed for.** You decide who the real humans are and turn them into brain pages.

**Batch 3 days at a time.** Digest files are small (5-20 KB each). Processing three days per agent iteration is 3x faster than one-at-a-time and still fits comfortably in your context window. Process oldest to newest.

For each **batch of 3 consecutive unprocessed days**, e.g. 2026-02-20 through 2026-02-22:

1. **Read all digests for those 3 days.** Each day's folder at `/data/email-collector/digests/YYYY-MM-DD/` contains one `.md` per connected Google account. Each digest separates "Triage" (real mail), "Signatures pending" (DocuSign-style), "Sent" (you replied), "Noise" (filtered automated). Focus on Triage.
2. **Identify real humans across the whole 3-day batch.** A real human sends mail from their personal or work address (not `noreply@`, not `notifications@`, not platform alerts). Group emails by sender first — someone who sent 4 emails across the 3 days should get ONE person page with 4 timeline entries, not 4 separate writes.
3. **For each real human across the batch**, use the gbrain MCP tools:
   - Check if a page already exists at `people/<first-initial>-<last-name>` (lowercase, dashes).
   - If no page: create one with frontmatter `type: person`, `email: <their email>`, `source: email-ingestion`, `created: <today's date>`.
   - If page exists: leave frontmatter alone but APPEND any timeline entries you haven't already recorded. Don't duplicate.
4. **Body paragraph.** One short paragraph of what you learned about them. Rewrite as new info comes in — don't let it grow forever.
5. **Timeline section.** For each email, add: `- YYYY-MM-DD — <subject> — [Open in Gmail](<link from the digest>)`. Newest first.
6. **Companies.** If several senders share a company domain, create a `companies/<name>` page and use `gbrain_link <person> <company> --type works-at` to connect them.
7. **Write the three "done" markers for the batch.** ONE marker per day, covering all three:
   ```bash
   mkdir -p /data/email-collector/digests/.processed
   for day in 2026-02-20 2026-02-21 2026-02-22; do
     echo '{"date":"'$day'","processed_at":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'","pages_touched":N}' \
       > /data/email-collector/digests/.processed/$day.json
   done
   ```
   Only write a marker after you've actually processed that day's emails. Never skip this step — the markers are what let you resume.

**Budget guidance.** For a 2-month backfill (~60 days) at 3 days per batch, that's ~20 agent iterations. Roughly 20-30 minutes of total work. If you run out of time mid-backfill, stop cleanly — the day markers make the next run pick up where you left off. Never process a batch without writing its markers.

After a few batches, **tell the user** how many person pages you've created so they can see the brain filling up in real time.

## Step 5 — schedule ongoing collection

The user picked an interval in Step 2 (default 30 min). Write a supervisord config that keeps pulling new mail on that cadence. Supervisord owns `/data/supervisord.d/` — put a file there and run `supervisorctl update`.

First, write the loop into its own script file. **Don't put the loop logic directly in `command=` — supervisord interprets `%` as a format character and chokes on shell arithmetic.** A standalone `.sh` sidesteps that entirely and is easier to read later.

```bash
mkdir -p /data/bin
cat > /data/bin/email-ingest-loop.sh <<'EOF'
#!/usr/bin/env bash
# Written by the email-to-brain-hosted recipe. Invoked by
# /data/supervisord.d/email-ingest.conf. Pulls new mail every
# $INTERVAL_S seconds with ±2.5 min jitter.
trap "exit 0" TERM INT
: "${INTERVAL_S:=1800}"
while true; do
  gbrain-email-collector collect --since 3d && gbrain-email-collector digest
  jitter=$((RANDOM % 300 - 150))
  sleep $((INTERVAL_S + jitter))
done
EOF
chmod +x /data/bin/email-ingest-loop.sh
```

Then write the supervisord config that runs it:

```bash
cat > /data/supervisord.d/email-ingest.conf <<'EOF'
; Written by the email-to-brain-hosted recipe. Edit cautiously — the
; agent installer will rewrite it if the user asks to change cadence.
[program:email-ingest-loop]
command=/data/bin/email-ingest-loop.sh
environment=INTERVAL_S="1800"
directory=/data
stdout_logfile=/dev/stdout
stdout_logfile_maxbytes=0
stderr_logfile=/dev/stderr
stderr_logfile_maxbytes=0
autostart=true
autorestart=true
startsecs=5
priority=30
stopsignal=TERM
stopwaitsecs=15
EOF

supervisorctl reread
supervisorctl update
supervisorctl status email-ingest-loop
```

If the user asked for a non-default interval, substitute the value into `INTERVAL_S=` in the `.conf` file before writing. `1800` = 30 min, `900` = 15 min, `3600` = 60 min.

## Step 6 — ongoing enrichment (optional scheduled)

Steady-state collection just keeps the digests fresh. Enrichment (Step 4) is an agent task, not a shell task, so it either:

- **Runs on demand** — the user asks "process my new emails" in chat and you walk the unprocessed digests. Good enough for low-volume inboxes. Default to this.
- **Runs on a schedule** — if the user specifically asks for hands-off operation, write a second supervisord entry that invokes `openclaw agent` every 3 hours with a prompt like "enrich any digest dates under /data/email-collector/digests/ that don't have a marker in .processed/." Only do this if asked.

For the default path, just tell the user:
> "I'll keep pulling your mail every 30 minutes. When you want the new messages turned into notes, say 'process my emails' and I'll walk through them."

## Step 7 — heartbeat and confirm

Write a setup-complete marker and tell the user in plain English what you just did:

```bash
mkdir -p $HOME/.gbrain/integrations/email-to-brain-hosted
echo '{"ts":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'","event":"setup_complete","version":"0.2.0"}' \
  >> $HOME/.gbrain/integrations/email-to-brain-hosted/heartbeat.jsonl
```

Then a chat message in the shape of:

> "Done. I pulled the last <window> of email — <N> days with activity, <M> total messages across <K> Google account(s). From those I wrote <P> person pages including <a couple of names>. New mail will be pulled every <interval>. Say 'process my emails' whenever you want me to update the brain with the latest."

## Architecture diagram (for your own debugging)

```
                                                      ┌──────────────────┐
                                                      │ Phoenix control  │
                                                      │ plane            │
                                                      │                  │
                                                      │ /api/tenants/:x/ │
                                                      │   google/        │
                                                      │   access-token   │
                                                      └────────┬─────────┘
                                                               │
                                                               │ short-lived
                                                               │ tokens
                                                               │
┌───────────────────────────────────────────────────────────────┼──────────┐
│ THIS CONTAINER                                                │          │
│                                                               ▼          │
│   supervisord ──► email-ingest-loop ──► gbrain-email-collector (code)    │
│                                             │                            │
│                                             ▼                            │
│                   /data/email-collector/messages/YYYY-MM-DD/*.json       │
│                   /data/email-collector/digests/YYYY-MM-DD/*.md          │
│                                             │                            │
│                                             ▼                            │
│                                 YOU (the agent, judgment layer)          │
│                                 read digests via shell                   │
│                                 write pages via gbrain MCP               │
│                                             │                            │
│                                             ▼                            │
│                                   people/*, companies/*, timeline        │
└──────────────────────────────────────────────────────────────────────────┘
```

## Troubleshooting for you (the agent)

- **`{"error":"unauthorized"}` on the token endpoint** → wrong `GBRAIN_TENANT_TOKEN` or the tenant's mcp_token was nulled by a migration. Tell the user, stop.
- **Collector runs but writes no files** → the Google account likely has no mail in the window OR the refresh token was revoked. Check `/data/email-collector/state/*.json` for `lastCollect`.
- **gbrain MCP calls succeed but chat says "0 pages"** → this means your write and the chat's read are on different gbrain processes fighting over PGLite. Make sure you invoke `openclaw agent` (which uses the warm gateway) rather than `openclaw agent --local` (which spawns a throwaway gbrain). The recipe scheduler in Step 5 uses the collector directly and doesn't hit this.
- **supervisorctl says "can't find config"** → double-check the file ended up at `/data/supervisord.d/email-ingest.conf` and that the base supervisord.conf has `[include] files = /data/supervisord.d/*.conf`.

## Why this recipe exists

Upstream `gbrain` `email-to-brain` delegates scheduling to OS cron and asks the installing agent to author a Node collector from scratch. Both fail in a hosted container: no cron daemon, no browser for OAuth, no consistent-install guarantee across tenants. This recipe is the hosted-mode adaptation — agent-driven install (markdown recipe), deterministic collector shipped in the image, supervisord as the cron replacement, Phoenix as the OAuth custodian.

Long-term plan: upstream the collector + a generalized recipe-scheduler to `garrytan/gbrain` so solo CLI users can also skip the 20-minute LLM-authored install.
