---
title: Posts
layout: docs
section: Content
section_order: 1
---

# Posts

Posts are the articles on Garry's List. Most are written by AI from a bundle of source material (tweets, articles, PDFs) and then reviewed by an editor before going live.

## Where to find posts

The admin sidebar has six post views. Each one is a different slice of the same set of articles.

| View | What's in it |
|---|---|
| **Pending Review** | AI is done writing — waiting for an editor to approve or reject. This is where you spend most of your time. |
| **All Posts** | Every post regardless of state. |
| **Published** | Anything live on the site (including ones that have been hidden from feeds). |
| **Archived** | Posts that have been pulled from feeds. |
| **Rejected** | Posts an editor said no to. They sit here unless you bring them back. |
| **Generating / Failed** | Posts the AI is currently writing, plus anything where the writing pipeline broke. |

## What "status" means

A post is always in exactly one of these states:

- **Draft** — Still being worked on. Editor hasn't approved it yet.
- **Published** — Live on the site.
- **Hidden** — Live (the URL still works) but not in feeds, the homepage, or channel pages. Use this when you want to quietly pull something out of circulation without killing it.
- **Archived** — Pulled from feeds. Stronger than Hide.
- **Rejected** — An editor decided not to run it. Sits in the Rejected queue.
- **Scheduled** — Approved with a future publish time. Goes live automatically.

## Common tasks

- **[Reviewing pending posts](/admin/docs/posts/reviewing)** — Approve, reject, hide, archive, and unreject.
- **[Editing a post](/admin/docs/posts/editing)** — All the fields in the post editor.
- **[Regenerate and reingest](/admin/docs/posts/regenerate)** — Throw away the AI's draft and try again.
- **[Writer Chat and Fact Check](/admin/docs/posts/writer-chat)** — Conversational editing with Claude and the LLM fact-checker.
- **[Pinning and bookmarks](/admin/docs/posts/pinning)** — Pin posts to the homepage and leave private notes.

## Things that don't exist (yet)

So you don't go looking for them:

- There is **no "Publish" button**. Use **Approve** — it's the same thing.
- There is **no scheduled-publish picker** in the editor.
- There is **no bulk action** on the index. No checkboxes, no "approve all". Each post is approved one at a time.
- There is **no duplicate / clone** action.
- There is **no Trash** for deleted posts. Delete is permanent.

## What each role can do

- **Authors** can create posts, see them in their own queue, and manage their own drafts. They cannot approve or reject.
- **Editors** can do everything authors can, plus approve, reject, hide, archive, and unreject. They cannot delete posts.
- **Admins** can do everything, including delete.
