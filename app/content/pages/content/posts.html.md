---
title: Posts
layout: docs
---

# Posts

![Posts Admin](/admin/docs/images/admin-posts.png)

Posts are the primary content type on Garry's List. They are AI-generated articles based on curated content bundles, reviewed by editors before publication.

## Post Lifecycle

1. **Generating** - AI is writing the post
2. **Pending Review** - Ready for editor review
3. **Published** - Live on the site
4. **Archived** - Removed from public view
5. **Rejected** - Not approved for publication

## Pending Review Queue

Access via **Admin > Pending Posts**

### Reviewing a Post

1. Click on a post title to open the editor
2. Review the generated content
3. Make edits as needed
4. Choose an action:
   - **Publish** - Make the post live immediately
   - **Schedule** - Set a future publish date/time
   - **Reject** - Send back with feedback
   - **Regenerate** - Request a new AI draft

### Per-Author Queues

The sidebar shows pending posts grouped by author. Click an author name to filter to their queue.

## Publishing

### Immediate Publish
Click "Publish" to make the post live immediately. It will appear on the homepage and in feeds.

### Scheduled Publishing
1. Click "Schedule"
2. Select date and time
3. The post will auto-publish at the scheduled time

## Post Editor

### Fields

| Field | Description |
|-------|-------------|
| Title | Main headline (required) |
| Subtitle | Secondary headline |
| Body | Main content (rich text) |
| Featured Image | Hero image for the post |
| Channel | Topic category |
| Author | Byline attribution |

### Rich Text Features
- Headers (H2, H3)
- Bold, italic, links
- Bullet and numbered lists
- Block quotes
- Embedded media

## Regeneration

If a post needs significant rework:

1. Open the post editor
2. Click "Regenerate"
3. Optionally add guidance for the AI
4. A new draft will be generated

The original draft is preserved in version history.
