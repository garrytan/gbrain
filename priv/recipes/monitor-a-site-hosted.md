---
id: monitor-a-site-hosted
name: Monitor a Site (Hosted)
version: 0.2.0
description: Generic site watcher. User says "monitor X" or "watch Y" — agent scopes the site with the user, fetches the most recent N items, files each one as a brain page via gbrain's brain-ops contract (meetings/<slug>/<date>.md, with backlinks to any people/companies mentioned), and registers an openclaw cron job for new items going forward.
category: sense
triggers:
  - "monitor"
  - "watch this site"
  - "watch the"
  - "track"
  - "keep an eye on"
  - "subscribe to"
  - "follow this"
  - "summarize"
setup_time: 3-5 min for the backfill, ~30s for the cron registration
cost_estimate: "$0.10–1.00 for a typical 5-item backfill (varies with page size + depth)"
---

# Monitor a Site (Hosted Mode)

**Purpose.** Turn any public web source — government meeting portals, blogs,
docket pages, RSS feeds, town zoning sites — into a stream of brain pages.
Backfill the most recent items now, then summarize new ones on a schedule.

**This file is written FOR YOU, the agent inside the tenant container.** Read
it top to bottom before doing anything. Confirm with the user at checkpoints
marked **ASK USER**. Don't skip steps.

## What you have to work with

- **gbrain's `brain-ops` skill** — already loaded as always-on context. It
  governs how you write to the harness: brain-first lookup, READ → ENRICH →
  WRITE loop, mandatory back-links, source attribution. You do NOT pick file
  paths; brain-ops + RESOLVER do that for you. Use the gbrain MCP tools
  (`search`, `query`, `get_page`, `put_page`, `add_link`, `add_timeline_entry`).
- **gbrain `data-research`** — first thing to try for fetch + summarize.
- **`pdftotext`, `curl`, `python3`, `node`** — escape hatches when
  data-research isn't enough.
- **`openclaw cron`** — the scheduler. Use this for the recurring run, NOT
  supervisord.

## Step 1 — ASK USER — scope

Ask, in chat, in your own words. You need four things back:

1. **What site.** A URL or a name like "SF Rules Committee." Confirm the
   canonical URL with the user before scraping.
2. **What "items" means.** Meetings? Blog posts? Filings? One brain page
   per what?
3. **How many to backfill.** Default `5`.
4. **Cadence going forward.** Default daily 09:00. Container TZ is UTC —
   if the user says "9am" without specifying, ask whether they mean local
   or UTC and convert before registering cron. (PT 9am = `0 16 * * *`
   during DST, 17 outside. ET 9am = `0 13 * * *` / 14.)

Save their answers.

## Step 2 — pick a slug

Make a kebab-case slug from the source name. "SF Rules Committee" →
`sf-rules-committee`. The slug becomes:

- the directory under `meetings/` (or whatever brain-ops files items as)
- the openclaw cron job name (`watch-<slug>`)
- the run-log directory (`/data/watches/<slug>/`)

## Step 3 — backfill the most recent N items into the harness

For each item, follow the harness-ops contract:

1. **Brain-first lookup.** Run `gbrain query "<item identifier>"` to see
   if a page already exists. If yes, you'll enrich it; if no, you'll
   create.
2. **Fetch the source.** Try `gbrain data-research --source <URL>` first.
   If it returns nothing or garbage (JS-rendered, auth-walled, PDF-only),
   fall back to `curl` + `pdftotext` / `python3` parsing. Always go all
   the way to the source documents — minutes PDFs, per-item detail pages,
   not just the index/agenda.
3. **Write the page via gbrain MCP.** For meetings, `put_page` to
   `meetings/<slug>/<YYYY-MM-DD>.md`. brain-ops handles the canonical
   path; you supply the content.
4. **Add backlinks for every person/company mentioned.** This is the Iron
   Law of brain-ops. Every supervisor named in a vote tally, every public
   commenter, every staff member quoted gets a backlink from their
   `people/<page>` to the meeting.
5. **Cite sources inline.** `[Source: <URL>]` after every fact. brain-ops
   enforces this; if you skip citations you're violating the contract.

### Page shape (what you generate; brain-ops handles where it lands)

For meetings:

```markdown
# <Committee> — <Date>

## TL;DR
2-3 sentence headline.

## Items

### <File number>: <item title>

**What it is.** One paragraph, quoting the operative legislative
language from the source.

**What happened.** Vote tally with names. "Passed 3-0 (Walton, Sherrill,
Mandelman)." If amended, what changed.

**Public comment.** One bullet per commenter with name + affiliation +
position. Skip section if none.

**What's next.** Where this advances. "Full Board April 27."

[Source: <per-item detail URL>]
[Source: <minutes PDF URL>]

### <Next item>
…

## What to watch
2-3 bullets — items still pending, surprises worth tracking.

## Sources
- Detail page: <URL>
- Minutes PDF: <URL>
```

For blogs / posts / filings, adapt the section headers but keep the
TL;DR + Sources structure.

After the backfill, **tell the user** how many pages you wrote and name
a couple. Don't move on until they've acknowledged.

## Step 4 — write the run script the cron will call

The cron job re-runs the same backfill flow on a schedule. Keep
idempotency in mind: brain-ops's `query` step already handles dedup
(existing pages get enriched, not duplicated). State for "items I've
seen" lives in the gbrain brain itself; you don't need a separate
state.json.

**Important — use your file-writing tool, NOT shell heredocs.** The
runtime sandbox refuses `cat > file << 'EOF' ... EOF`. Write
`/data/bin/run-<slug>.sh` as a normal file via your file tool, then
`chmod +x` separately.

Body to write:

```bash
#!/usr/bin/env bash
set -euo pipefail
SLUG="<paste slug>"
LOG="/data/watches/$SLUG/run.log"
mkdir -p "$(dirname "$LOG")"
echo "$(date -Iseconds) start" >> "$LOG"
# Re-run the same backfill flow you ran in Step 3, limited to recent items.
# Calling openclaw agent with a tight prompt is the simplest pattern:
openclaw agent -m "Run the monitor-a-site-hosted recipe step 3 for slug $SLUG, limit 3 most recent items, write any new ones to the harness via brain-ops" >> "$LOG" 2>&1
echo "$(date -Iseconds) done" >> "$LOG"
```

## Step 5 — register the cron job

```bash
openclaw cron add watch-<slug> \
  --schedule "<cron expression>" \
  --command "/data/bin/run-<slug>.sh"
```

Cron expression mapping (5 fields: min hour dom mon dow, ALL UTC):

| User asked for | Expression |
|----------------|------------|
| every hour | `0 * * * *` |
| every 6 hours | `0 */6 * * *` |
| daily at 09:00 UTC | `0 9 * * *` |
| daily at 9am Pacific (PDT) | `0 16 * * *` |
| daily at 9am Eastern (EDT) | `0 13 * * *` |
| weekdays at 09:00 UTC | `0 9 * * 1-5` |
| weekly Mondays at 09:00 UTC | `0 9 * * 1` |

Verify it landed. **If `cron list` doesn't show the job, stop.** Don't
write the heartbeat in Step 6; tell the user setup failed:

```bash
openclaw cron list | grep watch-<slug>
```

Test it once now so a broken script doesn't sleep until next interval:

```bash
openclaw cron run watch-<slug>
sleep 5
tail -20 /data/watches/<slug>/run.log
```

## Step 6 — heartbeat and confirm

Write a setup-complete marker so support can see what was installed:

```bash
mkdir -p $HOME/.gbrain/integrations/monitor-a-site-hosted
cat >> $HOME/.gbrain/integrations/monitor-a-site-hosted/heartbeat.jsonl <<EOF
{"ts":"$(date -u +%Y-%m-%dT%H:%M:%SZ)","event":"setup_complete","slug":"<slug>","schedule":"<cron expression>"}
EOF
```

Then a chat message in this shape:

> "Done. I summarized the last <N> items from <source> into your harness
> — you can read them under Notes → Meetings → <source name>. I'll
> check for new items <human cadence description> and add a page
> whenever there's something. Say 'show me what's new' anytime."

## Conventions you MUST follow

| Thing | Path |
|-------|------|
| Brain pages (you write via brain-ops, NOT direct file write) | `meetings/<slug>/<YYYY-MM-DD>.md` (brain-ops decides) |
| Run log (your wrapper writes directly) | `/data/watches/<slug>/run.log` |
| Run wrapper script | `/data/bin/run-<slug>.sh` |
| Cron job name | `watch-<slug>` |
| Heartbeat | `~/.gbrain/integrations/monitor-a-site-hosted/heartbeat.jsonl` |

The notes viewer in the workspace UI reads from `/data/brain/` (gbrain's
canonical brain tree). Anything you file via brain-ops shows up.

## Troubleshooting

- **`data-research` returns empty.** Likely JS-rendered. Look for an
  RSS feed or PDF on the same site, or write a curl+python3 fetcher.
- **Cron registers but never fires.** `openclaw cron runs <name>` for
  history. `openclaw cron run <name>` triggers manually.
- **Same item summarized twice.** brain-ops's brain-first lookup wasn't
  done. Add `gbrain query` BEFORE every put_page.
- **PDF-only sources.** `pdftotext` is in the image. Use it.

## Why this recipe is short

We deliberately don't ship per-vertical recipes. The capability — fetch a
page, summarize, file via brain-ops, schedule — is identical across "watch
X" use cases. brain-ops handles file paths, backlinks, citations, and
dedup; this recipe just wraps the fetch + the schedule + the scoping
conversation. Adding a new source = one chat message from the user, no
code change.
