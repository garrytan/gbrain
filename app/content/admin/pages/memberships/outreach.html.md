---
title: Outreach (v2 conversational)
layout: docs
---

# Outreach (v2 conversational)

Garry's List has two onboarding flows: the classic essay-based application (v1) and a newer conversational flow (v2). The v2 flow uses a back-and-forth email exchange instead of an upfront essay form.

This page covers the admin tools for managing those v2 conversations.

## Where to find it

Open the membership review interface (**Admin → Memberships → Review Mode**) and switch the sidebar filter to **Awaiting Reply**. These are v2 members where Garry's List has sent an outreach email and is waiting on the applicant.

## The outreach flow

Each v2 conversation goes through several steps. Each step is its own outreach email:

- **Step 1** — Initial outreach
- **Step 2, 3, ...** — Follow-ups, depending on the applicant's responses

The system writes a draft for each step using context from the previous reply. You review, edit if needed, and send.

## Per-membership actions

On a v2 membership detail page, you can:

| Action | What it does |
|---|---|
| **Generate outreach** | Generate the next step's email (e.g. step_1, step_2). |
| **Save outreach edits** | Save your edits to the draft subject or body. |
| **Send outreach** | Send the current step immediately via the OutreachMailJob. |
| **Queue outreach** | Mark the email as ready to send in the next batch. |
| **Delete outreach** | Soft-delete an unsent draft. (Status becomes "cancelled".) |

## Batch actions

Like welcome emails, outreach has batch tools:

- **Batch generate outreach** — Generates step_1 outreach for every v2 member who doesn't have one yet.
- **Send queued outreach** — Sends every queued outreach email in one Resend batch.

## Decide

At any point in the conversation, you can short-circuit and make a decision:

- Click **Decide** on the membership.
- Choose **Approve** or **Reject**.
- Optionally include a final email with the decision.

## Simulate Reply (dev only)

In development you'll see a **Simulate Reply** button that fakes an inbound email response. This is for testing the conversation flow locally — it does not exist in staging or production.
