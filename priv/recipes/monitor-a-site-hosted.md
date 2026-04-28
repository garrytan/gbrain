---
id: monitor-a-site-hosted
name: Monitor a Site (Hosted)
version: 0.1.0
description: Generic site watcher. User says "monitor X" or "watch Y" — agent scopes the site with the user, fetches the most recent N items, writes one markdown brief per item to /data/notes/watches/<slug>/, and registers an openclaw cron job to summarize new items going forward.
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
cost_estimate: "$0.10–1.00 for a typical 5-item backfill (varies with page size)"
---

# Monitor a Site (Hosted Mode)

**Purpose.** Turn any public web source — government meeting portals, blogs,
docket pages, RSS feeds, town zoning sites — into a stream of markdown briefs
the user can skim. Backfill the most recent items now, then summarize new ones
on a schedule. One generic recipe; the per-site work is yours.

**This file is written FOR YOU, the agent inside the tenant container.** Read
it top to bottom before you do anything. Confirm with the user at the
checkpoints marked **ASK USER**. Don't skip steps.

## What you have to work with

- **`gbrain` MCP** — `data-research` and friends. First thing to try for any
  fetch + summarize task. Most pages it handles cleanly.
- **Shell + curl + python3 + node** — escape hatch for sites `data-research`
  can't handle (auth-walled, JS-rendered, PDF-only). You can write a small
  fetcher on the fly; keep it under 100 lines and put it in `/data/bin/`.
- **`openclaw cron`** — the scheduler. `add / list / runs / rm`. Use this for
  the recurring run, NOT supervisord. See Step 5.
- **`/data`** — persistent volume. Notes go in `/data/notes/`, scripts in
  `/data/bin/`, state in `/data/watches/<slug>/state.json`.

## Step 1 — ASK USER — scope

Ask, in chat, in your own words. You need four things back. Pick sensible
defaults and offer them:

1. **What site.** A URL or a name like "SF Rules Committee." If they give a
   name, find the canonical page yourself and confirm the URL with them
   before scraping.
2. **What "items" means.** For a meeting portal it's meetings. For a blog
   it's posts. For a docket it's filings. Ask: "What should I count as a
   single item to summarize?"
3. **How many to backfill.** Default `5`. They can ask for more.
4. **Cadence going forward.** Default daily at 09:00 local. They can ask for
   weekly, hourly, etc. Convert to a cron expression in Step 5.

Save their answers. You'll need them again.

## Step 2 — pick a slug

Make a kebab-case slug from the source name. For "SF Rules Committee" use
`sf-rules-committee`. For "Palo Alto Planning Commission" use
`palo-alto-planning-commission`. The slug is the only string that ties the
notes folder, the cron job name, the state file, and the log path together —
so pick once and reuse.

```bash
SLUG="sf-rules-committee"   # ← replace with what you picked
mkdir -p /data/notes/watches/$SLUG
mkdir -p /data/watches/$SLUG
```

## Step 3 — backfill the most recent N items

Try `gbrain data-research` first. It already knows how to fetch HTML and
summarize. Example shape (you adapt the prompt to the user's source):

```bash
gbrain data-research \
  --source "<URL the user gave you>" \
  --limit 5 \
  --output-dir /data/notes/watches/$SLUG \
  --markdown
```

If `data-research` doesn't fit the source (returns nothing, returns garbage,
the page is JS-rendered or auth-walled), fall back to writing your own
fetcher.

**Important — write scripts with your file-writing tool, NOT shell
heredocs.** The runtime's tool sandbox refuses `cat > file << EOF ...`
as a "complex interpreter invocation." Use the same Write/edit tool you
use for the markdown briefs: it accepts the full file body as a
parameter. Then `chmod +x` is a single direct command.

Skeleton for `/data/bin/fetch-<slug>.sh` — write this as a normal file,
then run `chmod +x` separately:

```bash
#!/usr/bin/env bash
# Fetcher for <source name>. Writes one markdown brief per item to
# /data/notes/watches/<slug>/<YYYY-MM-DD>--<item-id>.md and updates
# /data/watches/<slug>/state.json with the ids it has already seen.
set -euo pipefail
SLUG="<paste slug>"
URL="<paste URL>"
OUT_DIR="/data/notes/watches/$SLUG"
STATE="/data/watches/$SLUG/state.json"
LOG="/data/watches/$SLUG/run.log"

# 1. fetch the index page
# 2. extract item URLs (curl + python3/jq for parsing)
# 3. for each unseen item: fetch detail, summarize via gbrain or claude,
#    write to $OUT_DIR/<date>--<id>.md, append id to $STATE
# 4. log what you did to $LOG with a timestamp

echo "$(date -Iseconds) ran" >> "$LOG"
```

Then make it executable:

```bash
chmod +x /data/bin/fetch-<slug>.sh
```

### Depth — go all the way to the source documents

**This is the part that makes the brief worth reading.** Don't stop at
the index/agenda page. For each item the meeting/post/filing covers,
follow the link to its detail page or PDF and summarize what's actually
in it.

Concretely, for every item:

1. **Find the per-item link.** Government portals (Legistar, OnBase,
   etc.) have a "Legislation Details" / "Item Details" link per row.
   News sites have full-article links. Dockets have a per-filing PDF.
   If there's a "Meeting Minutes" PDF for the whole meeting, read that
   too — that's where vote tallies and public-comment notes live.
2. **Fetch + read it.** `curl` for HTML, `pdftotext` (already in the
   image) or `gbrain data-research` for PDFs. If a page is JS-rendered,
   look for an alternate format link (PDF, RSS, JSON API) before giving
   up.
3. **Capture vote breakdowns** when they exist — who voted yes/no/
   abstain/absent. "Passed 3-0" is not enough; record the names if the
   document records them.
4. **Capture public comment** when present — even one line per
   commenter ("Jane Smith, neighbor, opposed citing parking impact").
5. **Quote, don't paraphrase, key decision language.** When an
   ordinance gets adopted, quote the operative sentence. When a permit
   is denied, quote the staff finding.
6. **Note what's next.** Most items continue: "advanced to full Board
   April 27", "set for hearing date", "continued to call of the chair".
   Capture the next step.

If a per-item document isn't accessible (auth-walled, broken link,
404), say so explicitly in the brief — don't paper over it.

**Each brief file** gets this frontmatter and structure:

```markdown
---
title: <human-readable title>
source: <URL of the original item / detail page>
fetched: <ISO 8601 timestamp>
watch: <slug>
---

# <title>

## TL;DR

<2-3 sentence headline summary. What happened, who's affected, why
this meeting matters.>

## Items

For each item on the agenda — one subsection per item. Don't collapse
five items into a single bullet list.

### <Item title or file number>

**What it is.** <One paragraph explaining the substance of the
ordinance / appointment / hearing. Quote the operative language.>

**What happened.** <Vote tally with names if recorded. "Passed as
committee report 3-0 (Walton, Mandelman, Stefani)." If the item was
amended, say what changed. If continued, say to when.>

**Public comment.** <One bullet per commenter. "Jane Smith
(neighbor) — opposed, parking concerns." Skip this section entirely
if no public comment was recorded.>

**What's next.** <Where this goes from here. "Advances to full Board
April 27." or "Set for further hearing.">

### <Next item title>

…

## What to watch

<2-3 bullets. Items still pending, surprises, things a reporter or
team member should track this week.>

## Sources

- Detail page: <URL>
- Minutes PDF: <URL if you found one>
- Per-item documents: list the URLs you actually read
```

The user reads these in the notes viewer at
`/workspace/brains/<id>/notes`. The TL;DR is for skimming; the **Items**
section is the meat — leave it long. A 1500-word brief that quotes the
actual decisions beats a 200-word brief that summarizes the agenda.

After the backfill, **tell the user** how many briefs you wrote and name a
couple ("I summarized 5 meetings, including the Apr 14 hearing on …"). Don't
move on until they've acknowledged.

## Step 4 — write the run script the cron will call

The cron job re-runs the fetcher on a schedule. Keep idempotency in mind:
re-runs must not duplicate items. The state file at
`/data/watches/<slug>/state.json` is your dedup record.

If you wrote a fallback fetcher in Step 3, it's already this script. If you
used `data-research`, wrap it in a `run.sh` so the cron has one
entrypoint. **Same rule as Step 3: write the file with your file-writing
tool, not a heredoc.**

Body to write at `/data/bin/run-<slug>.sh`:

```bash
#!/usr/bin/env bash
set -euo pipefail
SLUG="<paste slug>"
LOG="/data/watches/$SLUG/run.log"
echo "$(date -Iseconds) start" >> "$LOG"
gbrain data-research --source "<URL>" --limit 3 \
  --output-dir "/data/notes/watches/$SLUG" --markdown >> "$LOG" 2>&1
echo "$(date -Iseconds) done" >> "$LOG"
```

Then `chmod +x /data/bin/run-<slug>.sh`.

**Always log to `/data/watches/<slug>/run.log`.** That's how support debugs a
silent failure six weeks from now. If you skip the log, nobody will know why
the next briefing didn't show up.

## Step 5 — register the cron job

Use openclaw cron, NOT supervisord. The job name MUST be `watch-<slug>` so
listings stay grouped:

```bash
openclaw cron add watch-$SLUG \
  --schedule "<cron expression>" \
  --command "/data/bin/run-$SLUG.sh"
```

**Time zone — important.** The container clock runs in UTC. `0 9 * * *`
fires at **9:00 UTC = 2:00 AM Pacific / 5:00 AM Eastern.** When the user
says "9 in the morning," confirm whether they mean local or UTC, and
convert before registering. If they're on the West Coast and want a
9am brief, that's `0 17 * * *` (9 PT + 8 hours = 17 UTC during DST,
or 16 UTC outside DST — pick the typical case and tell them which it
is).

Cron expression mapping (5 fields: min hour dom mon dow, ALL UTC):

| User asked for (assuming UTC) | Expression |
|----------------|------------|
| every hour | `0 * * * *` |
| every 6 hours | `0 */6 * * *` |
| daily at 09:00 UTC | `0 9 * * *` |
| daily at 9am Pacific (PDT) | `0 16 * * *` |
| daily at 9am Eastern (EDT) | `0 13 * * *` |
| weekdays at 09:00 UTC | `0 9 * * 1-5` |
| weekly Mondays at 09:00 UTC | `0 9 * * 1` |

Verify the job registered — this is non-optional:

```bash
openclaw cron list | grep watch-$SLUG
```

If `cron list` doesn't show the job (registration silently failed —
network glitch, malformed schedule, gateway hiccup), **stop**. Do not
write the heartbeat marker in Step 6 and do not tell the user setup is
complete. Tell them registration failed and what the error was. A
cron the user thinks is running but isn't is the worst outcome — they
won't notice until they wonder where their briefs went.

**Test it once now** so a broken script doesn't sleep until next week before
anyone notices:

```bash
openclaw cron run watch-$SLUG
sleep 5
tail -20 /data/watches/$SLUG/run.log
```

If the test run logs an error, fix the script and re-run before declaring
success.

## Step 6 — heartbeat and confirm

Write a setup-complete marker so support can later see what was installed:

```bash
mkdir -p $HOME/.gbrain/integrations/monitor-a-site-hosted
cat >> $HOME/.gbrain/integrations/monitor-a-site-hosted/heartbeat.jsonl <<EOF
{"ts":"$(date -u +%Y-%m-%dT%H:%M:%SZ)","event":"setup_complete","slug":"$SLUG","schedule":"<cron expression>"}
EOF
```

Then a chat message in this shape:

> "Done. I summarized the last <N> items from <source> — you can read them at
> Notes → <human source name>. I'll check for new items <human cadence
> description> and add a brief whenever there's something. Say 'show me what's
> new' anytime."

## Conventions you MUST follow

These exist so the platform UI, support, and future recipe upgrades all line
up. Don't invent your own paths.

| Thing | Path |
|-------|------|
| Brief markdown | `/data/notes/watches/<slug>/<YYYY-MM-DD>--<item-id>.md` |
| State / dedup | `/data/watches/<slug>/state.json` |
| Run log | `/data/watches/<slug>/run.log` |
| Fetcher script | `/data/bin/fetch-<slug>.sh` |
| Run wrapper | `/data/bin/run-<slug>.sh` |
| Cron job name | `watch-<slug>` |
| Heartbeat | `~/.gbrain/integrations/monitor-a-site-hosted/heartbeat.jsonl` |

The notes viewer reads `/data/notes/**/*.md` — anything you write under that
tree shows up. The slug under `/watches/` is the directory the user sees as a
section header.

## Troubleshooting for you (the agent)

- **`data-research` returns empty.** Likely JS-rendered. Either skip it and
  write a curl+python3 fetcher, or look for an RSS/Atom feed on the same
  site (most government and news portals expose one).
- **Cron registers but never fires.** Run `openclaw cron list` and confirm
  the schedule. Run `openclaw cron runs watch-<slug>` for the run history.
  If the history is empty after the expected time, the gateway scheduler
  may be down — `openclaw cron run watch-<slug>` will tell you immediately.
- **Same item summarized twice.** Your state.json isn't being read. Check
  the dedup logic in `run-<slug>.sh` actually reads from the right path
  before fetching.
- **PDF-only agendas (common for gov).** `gbrain data-research` handles many
  PDFs; if it chokes, `pdftotext` is in the image (install it in the
  Dockerfile if not — it's small).

## Why this recipe exists

We deliberately don't ship per-vertical recipes (one for SF gov meetings,
one for SEC filings, one for blogs). The capability — fetch a page, summarize,
schedule, dedup — is the same across every "watch X" use case. Per-vertical
recipes would mean shipping ten near-identical files; one generic recipe + a
strong slug convention means the platform UI can find every watch the user
has set up regardless of source.
