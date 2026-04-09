---
title: Background Jobs
layout: docs
section: System
section_order: 1
---

# Background Jobs

Garry's List runs a lot of work in the background — generating posts, sending digests, crawling links, indexing for search. There are several admin pages for keeping an eye on it all. Each one watches a different layer of the stack.

## Background Runs

**URL:** `/admin/background_runs`

This is the main monitoring dashboard. It pulls together six different "run" tracking models into one view:

| Type | What it tracks |
|---|---|
| **Post Gen** | Post generation pipelines (writing, fact-checking, image generation). |
| **Digest** | Weekly email digest assembly and delivery. |
| **Event Email** | Per-event email batches. |
| **Enrichment** | Enrichment jobs (filling in missing data on people, candidates, articles). |
| **Crawl** | Web crawl jobs. |
| **Voice Lab** | Voice synthesis and audio generation. |

### What you can see

- **Stats** — Total / Active / Failed / Completion-rate at the top.
- **List** — Up to 50 runs per page, filterable. Auto-refreshes every 10 seconds.
- **Filters** — Three dropdowns at the top:
  - **Type** — All, or one of the six categories above.
  - **Status** — All, Active, Completed, or Failed.
  - **Time range** — Last hour, last 24 hours, last 7 days, last 30 days.

### What you cannot do

Background Runs is **read-only**. There are no Retry, Cancel, or Clear buttons on this page. It is for watching, not acting. To take action on stuck work, use one of the other pages below.

## Stuck Jobs

**URL:** `/admin/stuck_jobs`

A separate page that hunts for *application objects* (Posts, Stories, X threads, Events, Elections, Channels, Media) where a job has been running too long and probably died. Each row has a:

- **Mark Failed** button — Sets the object's status field to `failed` so it stops looking stuck and can be retried or reingested through its own UI.

This is the page to visit when something has been "generating" for hours and you know it's not actually working.

## Mission Control

**URL:** `/jobs`

This is the SolidQueue built-in dashboard. It shows the *raw* job queue — every queued, running, scheduled, and failed SolidQueue job, with details for each. From Mission Control you can:

- Inspect job arguments
- Retry failed jobs at the queue level
- Cancel scheduled jobs
- See which queue is backed up

Use Mission Control when you need to operate on the queue itself, not on a domain object. (For example: "the digest queue has 5,000 backlogged jobs — what's in there?")

## Cron Dashboard

**URL:** `/admin/cron_dashboard`

Monitors SolidQueue's recurring jobs — the things that run on a schedule (every 5 minutes, every hour, daily at 6am). Use it to check that the cron is healthy and seeing recent runs.

## Email Runs

**URL:** `/admin/email_runs`

Specifically tracks email batch runs (weekly digests, event emails, etc.) at a higher level than Background Runs. Useful when an email batch fails and you want to drill into which addresses succeeded and failed.

## Where to start when something's wrong

A rough decision tree:

1. **A specific post is stuck.** → Check **Stuck Jobs** for that post; mark it failed; reingest it from the post page.
2. **The whole site feels slow / jobs are backing up.** → Open **Mission Control** to see queue depth.
3. **A scheduled job didn't run.** → Open **Cron Dashboard**.
4. **A batch of emails failed to send.** → Open **Email Runs** or the relevant Memberships batch action.
5. **You just want a high-level "is everything okay?".** → Open **Background Runs**.

## Things that don't exist (yet)

- **No retry button** on Background Runs. Retrying happens at a layer below (Stuck Jobs, Mission Control, or the object's own page).
- **No filter by individual job class** on Background Runs. Filtering is by the six high-level categories only.
- **No alerting** in the dashboard. For alerts, see Sentry.
