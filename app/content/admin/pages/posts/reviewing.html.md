---
title: Reviewing pending posts
layout: docs
---

# Reviewing pending posts

This is the day-to-day work of editing Garry's List. The AI writes drafts; you decide which ones make it onto the site.

## The Pending queue

Open **Pending Review** in the admin sidebar. You'll see every post the AI has finished writing that's still waiting for an editor.

### Filtering the queue

The Pending page can get long. Use the filters in the right sidebar to narrow it down:

- **By author** — Click an author name to see only their drafts.
- **By X account** — Only posts sourced from a particular Twitter account.
- **Bookmarked** — Only posts you've personally bookmarked. See [Pinning and bookmarks](/admin/docs/posts/pinning).
- **Bookmark folder** — Bookmarked posts grouped by folder.
- **Tier** — quick / lfg / mega / lfg_mega / revise. This reflects how much research the AI did when writing the post.

## Reviewing a single post

1. Click a post title in the queue. You'll land on the editor.
2. Read the article. Make any edits you want directly in the body field — changes save when you click **Save** in the editor toolbar.
3. When you're happy, use the buttons at the top of the page:
   - **Approve** (green) — publishes the post immediately.
   - **Reject** (red) — kicks it back. The post moves to the Rejected queue.

> There is **no separate "Publish" button**. Approve is publish.

### What if I'm not sure?

You can leave a post in Pending Review as long as you want. Nothing happens automatically. Come back later.

## After a post is published

When you open a post that's already live (or find it in **Published**), the action buttons change:

- **Hide** (orange) — Removes the post from feeds, but the URL still works. Reversible with **Unhide**.
- **Archive** (red) — Stronger removal. Use this when you want a post out of circulation entirely.

### Hide vs. Archive

- **Hide** is for "I don't want this in the feed right now but I might bring it back." The URL still works for anyone who has it.
- **Archive** is for "this is done." It's pulled from feeds completely. You can still find it in the Archived queue.

Both actions are reversible. Neither one deletes the post.

## After a post is rejected

A rejected post sits in the **Rejected** queue. To bring it back:

1. Open the **Rejected** queue.
2. Open the post.
3. Click **Unreject** (green). The post moves back to Draft so it can be edited and re-approved.

## Generating / Failed

This view shows two kinds of posts:

- **Generating** — The AI is currently writing the article. Wait for it to finish.
- **Failed** — Something broke in the writing pipeline. Open the post to see the error. Often the fix is to [regenerate or reingest](/admin/docs/posts/regenerate).
