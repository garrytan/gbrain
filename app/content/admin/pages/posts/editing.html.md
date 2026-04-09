---
title: Editing a post
layout: docs
---

# Editing a post

Click any post title in the admin to open the editor. What you see depends on whether the AI wrote the post or whether it was written by hand.

## AI-generated posts

These are the vast majority. The editor shows:

| Field | What it is |
|---|---|
| **TLDR** | One or two sentences that show at the top of the article. |
| **Body (Markdown)** | The article itself, in markdown. You can drop in tweets, YouTube videos, PDFs, and other media using `{{...}}` shortcodes. |
| **Call to Action** | Optional. Pick a type (Email / Attend / Sign / Call / Share / None), then fill in the action text, URL, and deadline. |
| **Status** | Dropdown to manually set draft / scheduled / published / etc. Most of the time you'll change this with the **Approve** / **Reject** buttons instead. |
| **Display Date** | The date readers see on the post. Defaults to the source tweet's date. |

## Manually written posts

These have a single rich-text **Content** field instead of a markdown body. Otherwise the same fields apply.

## Embed shortcodes

The body field accepts these shortcodes — they render as embedded media when the post is published:

- `{{media:ID}}` — A piece of media from the post's bundle.
- `{{tweet:URL}}` — A Twitter/X embed.
- `{{youtube:URL}}` — A YouTube embed.
- `{{pdf:URL}}` — A PDF link.
- `{{card:URL}}` — A link card with title, image, and description.
- `{{excerpt:ID|text}}` — A pull quote from a source.
- `{{media_suggestion_prompt:text}}` — A placeholder for media that's still being generated.

## The right sidebar

### Featured Image

The hero image at the top of the post.

- **Caption** — Shown under the image.
- **Source URL** — Linked under "Source:" below the image.
- **Generate Image** button — Uses AI to make a new hero image. See [Writer Chat and Fact Check](/admin/docs/posts/writer-chat) for how AI tools work.

### Permaslugs

The URL the post lives at. Posts can have multiple slugs (useful when you rename a headline but want old links to keep working).

- **Add** a new slug.
- **Set as primary** — Picks which slug is the canonical one.
- **Delete** a slug you don't want anymore.

### Authors

Multi-select. Drag to reorder. The first author in the list is the primary byline.

There's also a **Byline Override** field. If you fill it in, it replaces the byline entirely with whatever text you type. Use this for outside contributors or special cases.

### Channels

Tag the post with Issues, Races, Propositions, Politicians, and Regions. A post can be in many channels — the more accurate tagging, the better readers can find it.

The channel picker is grouped by type so you can tell at a glance whether you're picking a topic, an election, or a region.

### Reviewers

Only appears if the post has draft comments or assigned reviewers. Used when one editor wants another editor to take a look before approving.

## Saving

Use the **Save** button in the editor toolbar. The form does not auto-save — make sure you click Save before navigating away.

If two people edit the same post at the same time, the second save will fail with an "out of date" message. Reload and re-apply your changes.
