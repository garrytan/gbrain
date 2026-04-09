---
title: Stories
layout: docs
section: Content
section_order: 2
---

# Stories

A Story is a container that groups several Posts under one ongoing topic — a campaign, a city hall fight, an unfolding scandal. Each Story has its own title, summary, and editorial commentary.

In the hierarchy: **Channel → Story → Post**. A Story belongs to one channel; a Post can belong to many Stories.

## Where to find Stories

Open **Admin → Stories**. The index has four tabs:

| Tab | What's in it |
|---|---|
| **Published** | Stories live on the site. |
| **Draft** | Stories you're still building. Not visible to readers. |
| **On Deck** | Stories the system is watching but isn't ready to publish. |
| **Archived** | Stories pulled from active rotation. |

Each row shows the title, post count, channels, the date of the latest post in the story, and whether it's pinned to the homepage.

## Creating a Story

1. Click **New Story** at the top of the index.
2. Fill in:
   - **Title** — The story headline.
   - **TLDR** — A short summary.
3. Save. The story is created in **Draft** state.

You'll fill in posts after creating it. A blank story isn't useful by itself.

## Adding posts to a story

A Story has two tabs on its detail page: **Posts** and **Story Finder**.

### From the Posts tab

Scroll down to **Suggested Posts**. The system finds posts from the channel that look related (using embedding similarity) and lists them with a relevance score (0–100%).

Click **Add** next to any suggestion. The post is linked to the story and shows up in the Posts list above.

### From the Story Finder tab

Story Finder runs an Exa web search using the story's title and TLDR. It returns clusters of articles from around the web that look story-relevant, ranked by a "worthiness" score.

For each cluster you can:

- Click **Draft** — Creates a brand new post from that cluster and adds it to the story. The AI writing pipeline kicks off in the background.
- Or paste URLs into the composer box at the bottom of the page and click submit. A new post is generated from those URLs and added to the story.

### Removing a post

On the Posts tab, click the remove button next to any post in the story. The post itself is not deleted — it's just unlinked from the story.

## Story status

- **Draft** — Not visible to readers. Build it up, then publish.
- **Published** — Live on the site.
- **On Deck** — A holding state. The story exists but isn't ready to publish. Promoting an On Deck story moves it to Published and regenerates its title/TLDR.
- **Archived** — Pulled from active display. Reversible (unarchive moves it back to Draft).

### Status actions

On the story detail page, the buttons available depend on the current status:

- **Draft → Publish**
- **Published → Archive**, **Pin** / **Unpin** (homepage)
- **On Deck → Promote** (to Published) or **Archive**
- **Archived → Unarchive** (back to Draft)

## Story Finder per channel

Each channel also has its own Story Finder (see [Channels](/admin/docs/channels)). The channel-level finder is broader — it scans for new stories that don't exist yet. The story-level finder narrows that scan to a specific story you've already created.

## Things that don't exist (yet)

- **No drag-and-drop reordering** of posts in a story. Posts are sorted by display date, newest first. You can't manually reorder them.
- **Publishing a story does not publish its posts.** Story status and Post status are independent. You still publish each post on its own.
- **No commentary editor in the index view.** Per-post commentary (the editorial note attached to each post in the story) is editable only on the story detail page.
