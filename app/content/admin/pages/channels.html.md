---
title: Channels
layout: docs
section: Content
section_order: 3
---

# Channels

A Channel is a tag that organizes posts by topic, election, or geography. Readers browse the site by channel ("Housing", "SF Mayor 2024", "Oakland"). Editors tag posts with one or more channels when reviewing them.

## Channel types

There are six kinds of channels — each one serves a different purpose:

| Type | What it represents | Examples |
|---|---|---|
| **Issue** | A topic the site covers | Housing, Public Safety, Transit |
| **Race** | An election race | SF Mayor 2024, SF DA 2024 |
| **Proposition** | A ballot measure | SF Prop M 2024, CA Prop 36 |
| **Politician** | A specific elected official | (added as needed) |
| **Region** | A geographic area | SF, Oakland, Sacramento, Bay Area |
| **System** | Internal-use channels | "ignored" (for non-political content) |

## Where to find channels

Open **Admin → Channels**. The list shows every channel sorted by post count (busiest first), with type badges and active/inactive status.

Click any channel to open its detail page.

## Creating and editing channels

> ⚠️ **The `name` and `channel_type` are set when a channel is first seeded and can't be edited from the admin UI.** New channels are added through database migrations, not through the web. If you need a brand new channel type, ask an engineer.

For an existing channel you can edit:

| Field | What it is |
|---|---|
| **Display name** | The human-readable name shown on the site ("Housing & YIMBY"). |
| **Description** | A short explanation of what the channel covers. |
| **Summary** | The longer AI-generated paragraph that appears on the public channel page. |
| **Position** | Sort order. Lower numbers appear first. |
| **Active** | Toggle to show or hide the channel. |
| **Keywords** | Used internally for fuzzy matching. (Display only — edit via migration.) |

To edit: open the channel and click **Edit**.

## What you can do on a channel page

The channel detail page shows:

- The description, keywords, and AI-generated summary.
- A list of recent posts in the channel.
- A **Story Finder** panel — see below.

### Regenerate Summary

The summary that appears on the public channel page is written by an LLM. If it's stale or wrong, click **Regenerate Summary**. The job runs in the background; the page polls until it's done.

### Scan for News

Click **Scan Now** to ask Exa (a web search API) to find new content related to this channel. Results appear as a list of clusters with worthiness scores. From there you can drill in and create new Stories or Posts from the findings.

This is how new stories get sourced for an issue channel — you scan, see what's out there, and turn the most worthy clusters into posts.

## How a post gets a channel

A post can be in **many channels** — it's a many-to-many relationship.

There are three ways a channel gets attached to a post:

1. **Manually by an editor** — In the post editor, the right sidebar has channel pickers grouped by type. Pick as many as apply.
2. **Automatically by the AI** — When a post is generated, the classifier suggests channels based on the content. These are marked as "inherited" (AI-suggested) so editors can see what was chosen automatically.
3. **Reclassify** — On any post, you can run the reclassifier to ask the AI to re-pick channels. Useful after editing.

## Things that don't exist (yet)

- **No bulk "Change Channel" action** on the post index. Each post's channels are edited one at a time.
- **No color picker.** Channels don't have per-channel colors.
- **No quick-toggle** for active/inactive on the index page. Click Edit to toggle.
- **No ability to create or delete channels from the admin UI.** Both happen through migrations.
- **No keyword editor in the form.** Keywords are seeded and only updatable through migrations.
