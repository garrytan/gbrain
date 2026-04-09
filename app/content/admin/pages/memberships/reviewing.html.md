---
title: Reviewing applications
layout: docs
---

# Reviewing applications

The main day-to-day task in the Memberships section. Decide who gets in, who doesn't, and who needs more thought.

## Two ways to review

You can review applications from two places:

1. **The index page** (`/admin/memberships`) — quick decisions on a row-by-row basis.
2. **Review Mode** — a richer side-by-side interface with a sidebar list and a full detail panel. Open it with the **Review Mode** button at the top of the index, or by clicking **Review to Approve** on any applied row.

Most editors prefer Review Mode because everything you need is on one screen.

## Review Mode layout

- **Left sidebar** — A scrollable list of memberships filtered by one of several queues (see below).
- **Main panel** — The full detail of whichever membership you've selected.

### Sidebar filters

| Filter | What's in it |
|---|---|
| **To Review** | No welcome email sent yet. Not rejected, archived, blocked, or awaiting reply. This is where new applications land. |
| **Awaiting Reply** | (v2 conversational members only) — the system has sent an outreach email and is waiting for a response. |
| **Skipped** | Applications you've marked to skip, plus any with bounced emails. |
| **Sent** | Welcome emails that have been sent (or are in the process of sending). |
| **Archived** | Archived or blocked memberships. |
| **All** | Everything in the system that's applied / approved / archived / blocked. |

There's also a search box for filtering by name or email.

## What you see when reviewing

The detail panel has several sections, top to bottom:

### Safety warnings (if applicable)

If the applicant matches a block list, is flagged as an elected official, or is flagged as press, you'll see a colored banner at the top. Don't skip past these.

### Status banner

Shows the current status, membership type (standard or lifetime), and key dates (applied, approved, activated, expires). Below the banner are the action buttons available for this status.

### Background screening

The AI's read on the applicant. Shows:

- **Affinity score** — color-coded (green / yellow / red).
- **Recommendation** — like "Strong Approve" or "Reject".
- **Reasoning** — the AI's narrative explanation.
- **Flags** — anything that stood out (safety concerns, etc.).

If you don't trust the score (or it's stale), click **Re-score** to re-run it. This re-runs only the LLM evaluation and keeps the existing social data.

### Essays and application data

The four essay questions:

1. Where you grew up
2. A civic anger story
3. What's most broken
4. An influential leader

Plus the civic issues they selected, the engagement methods they checked, their location, and how they heard about Garry's List.

### Social verification

X/Twitter and LinkedIn snapshots, if connected. Use **Resync X** or **Resync LinkedIn** if you suspect the snapshot is stale — these clear the cached data and re-fetch.

### User notes (right sidebar)

The same User Notes widget from the [user page](/admin/docs/users). You can add a note about the applicant, optionally with a 1–5 star rating. Garry's ratings count 3× when computing the user's overall admin rating.

## Decisions you can make

The action buttons on the status banner depend on the current status:

### When Applied

- **Approve** — Move to Approved. You'll be asked whether to queue or send the welcome email immediately. The user can now pay to activate.
- **Reject** — Move to Rejected. Confirmation required.
- **Skip** — Hide this application from the To Review queue without rejecting it. Comes back to the Skipped queue. Use when you're not sure and want to come back later.
- **Archive** — Move to Archived. Stronger than Skip.

### When Approved

- **Unapprove** — Send back to Applied. Use if you approved by accident or changed your mind.
- **Grant Lifetime** — Skip the Stripe payment step. Activates the membership and sets it to lifetime type.

### When Rejected

- **Unreject** — Send back to Applied for another look.

### When Draft

- **Submit Draft** — Move a draft application to Applied on behalf of the user. Useful when you want to push someone through who didn't finish on their own.

### Anytime

- **Block** — Block the membership. Stores the prior status so you can restore it later if you unblock.

## After approval: what happens next

When you approve someone:

1. Their status changes to **Approved**.
2. A welcome email is queued (or sent immediately, depending on your choice).
3. The user gets the email with a link to pay.
4. When they pay through Stripe, the status flips to **Active**.

If they never pay, they stay in Approved indefinitely. There's no auto-expiry.

## Audit trail

Every approval, rejection, block, and merge is logged. You can see the audit trail on the user page under the **Audit Log** tab.
