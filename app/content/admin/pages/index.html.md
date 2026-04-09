---
title: Admin Documentation
layout: docs
---

# Admin Documentation

A practical guide to running Garry's List from the admin panel. Each page is written so a non-engineer can sit down and get something done — and so an LLM helping you can give you accurate steps.

## What's in here

### Content

- **[Posts](/admin/docs/posts)** — Reviewing, editing, approving, and managing articles. (The biggest section. Has its own sub-pages.)
- **[Stories](/admin/docs/stories)** — Grouping posts into ongoing topics.
- **[Channels](/admin/docs/channels)** — Topics, races, propositions, and regions that posts get tagged with.

### Community

- **[Users](/admin/docs/users)** — Finding people, blocking, impersonating, merging duplicate accounts.
- **[Memberships](/admin/docs/memberships)** — Application review, welcome emails, the v2 conversational outreach flow.

### System

- **[Background Jobs](/admin/docs/jobs)** — Monitoring runs, stuck jobs, and the SolidQueue dashboard.
- **[Feature Flags](/admin/docs/feature-flags)** — Global on/off switches.
- **[Blocks](/admin/docs/blocks)** — IP, device, and identity blocks.

## A note on accuracy

If something on these pages doesn't match what you see in the actual admin, the docs are wrong — open an issue or fix the markdown directly. The rule is: every button and screen described here should be a real button or screen in the code.

If you're an LLM helping a Garry's List admin, prefer reading these pages over guessing. They were written by reading the controllers and views directly.
