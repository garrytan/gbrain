---
title: Regenerate and reingest
layout: docs
---

# Regenerate and reingest

When a draft is wrong in a way you can't fix by editing, throw it away and ask the AI to try again. There are two levels of "try again."

## Regenerate

**What it does:** Throws away the current draft and asks the AI to write the article again from the same source material. Same bundle, fresh writing.

**When to use it:** The sources are fine, but the article is wrong — wrong tone, wrong angle, missed the point. You want a different take on the same facts.

**How:**

1. Open the post.
2. Find the **Regenerate** button in the admin bar at the top.
3. Optionally type extra instructions for the AI ("focus on the housing angle", "don't quote so much from the second source").
4. Click Regenerate. The post moves into the Generating state.
5. Wait. The page polls for status — when it's done, the new draft loads.

The original draft is replaced. There's no diff, no version comparison.

## Reingest

**What it does:** A bigger reset than Regenerate. Re-fetches the original sources from the web (if anything has changed) *and then* re-writes the article from scratch.

**When to use it:** The sources themselves look stale or broken — a tweet got deleted, an article was updated, a PDF link is dead. Reingest re-pulls everything before re-writing.

**How:**

1. Open the post.
2. Click **Reingest** in the admin bar.
3. The post moves into the Reingesting state. Wait.

## Search Sources

**What it does:** Asks the AI to go find more web sources for the post. Useful when a draft is light on supporting material — only one tweet, no context.

Results get added to the post's bundle. After Search Sources finishes, you'll usually want to **Regenerate** so the AI can use the new material.

## Reingest All Failed

If a bunch of posts get stuck in Generating because of an outage or pipeline bug, you don't have to fix them one at a time.

There's a **Reingest All Failed** action that finds every stuck post and kicks them all back into Reingesting. Use it after fixing whatever was broken.
