---
title: Welcome emails
layout: docs
---

# Welcome emails

When you approve a membership, the system writes a personalized welcome email for that person. The email isn't sent automatically — it sits in a queue until you (or a batch action) sends it.

## The lifecycle

A welcome email goes through these states:

- **Ungenerated** — Approval happened but the AI hasn't written the email yet.
- **Approved** (queued) — Email is written, ready to send. Waiting in the queue.
- **Sending** — Currently being delivered.
- **Sent** — Delivered.
- **Failed** — Delivery failed.
- **Bounced** — Recipient address bounced.

## Doing things one at a time

On any individual membership, the detail page lets you:

- **Generate** the welcome email (if it doesn't exist yet).
- **Edit** the subject and body before sending. Click into them, make changes, and **Save Edits**.
- **Regenerate** to throw away an unsent draft and ask the AI to write a new one. Your previous edits are kept if you've made any.
- **Send** to deliver immediately.

## Batch actions

Most of the time you don't want to manage emails one by one. The Memberships review page exposes batch actions:

| Action | What it does |
|---|---|
| **Batch generate welcome emails** | Generates emails for every approved member who doesn't have one yet. |
| **Batch regenerate** | Re-generates every unsent welcome email (useful after a prompt change). |
| **Send queued welcomes** | Sends every email in the "Approved" (queued) state in one batch through Resend. |
| **Retry failed welcomes** | Re-attempts every email currently in the Failed state. |
| **Retry stuck sending** | Recovers any emails stuck in "sending" for more than 15 minutes. |

These actions live in the review counts footer on the Membership review page.

### Typical workflow

1. Spend an hour approving applications. This queues up welcome emails.
2. Click **Batch generate** to make sure every approval has an email written.
3. Spot-check a few. Edit any that need it.
4. Click **Send queued welcomes**. They all go out together.

## What if delivery fails?

If an email fails or bounces:

- **Failed** — Often a transient Resend or recipient-server issue. Click **Retry failed welcomes** to try them all again.
- **Bounced** — The recipient address is bad. The user shows up in the **Skipped** queue with a bounced badge. You can clear the bounce flag from the [user page](/admin/docs/users) (under the email section, click **Clear bounce**) once you've fixed the address.

## Stuck in "sending"

Sometimes an email gets stuck in "sending" status because the delivery worker died mid-send. The **Retry stuck sending** batch action looks for anything that's been "sending" for over 15 minutes and resets it so it can try again.
