---
title: Writer Chat and Fact Check
layout: docs
---

# Writer Chat and Fact Check

Two AI-assisted tools that live in the post editor's admin bar.

## Writer Chat

A side-by-side interface for editing a post by talking to Claude. The article is on the left, a chat with Claude is on the right. You ask for changes; Claude proposes edits; you preview and apply.

### Opening it

Click **Writer Chat** in the admin bar at the top of any post. (Requires the `writer_chat_mode` feature flag to be on — see [Feature Flags](/admin/docs/feature-flags).)

### What you can ask

Anything you'd ask a copy editor:

- "Tighten the third paragraph."
- "Add a quote from the second source about housing."
- "The headline is too long — give me three alternatives."
- "Cut the paragraph about parking. It's off-topic."

Claude proposes edits as a *plan*. You can review the plan before any changes hit the post.

### Applying edits

When you're happy with Claude's plan, click **Execute** (or whatever the apply button is named in the chat panel). The plan is applied as a single batch — you don't have to approve each change individually.

If something looks wrong after applying, just edit the post normally to fix it. Writer Chat doesn't lock the body field.

## Fact Check

An LLM-powered review of every claim in the article.

### Running it

1. Open the post.
2. Click **Generate Fact Check** in the admin bar. The job runs in the background.
3. When it finishes, the button changes to **Apply Fact-check (N)**, where N is the number of findings that need attention.

### Reading the results

Open the fact-check view. Each finding is tagged:

- **Actionable** — A specific claim the AI thinks needs correcting. Has a suggested fix.
- **Advisory** — A weaker concern. Worth a look but not necessarily wrong.
- **Red / Yellow** — Severity flags. Red is "definitely review this." Yellow is "maybe."

### Applying corrections

For each actionable finding you can apply the suggested fix in one click. The body of the post is updated with the correction.

You can also dismiss a finding if you think the AI is wrong about it.

### When to run Fact Check

- Before approving any post that makes specific factual claims (numbers, dates, quotes).
- After regenerating, since the new draft might have introduced new errors.
- Before scheduling a post that will go live while you're not around.
