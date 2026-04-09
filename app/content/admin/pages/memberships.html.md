---
title: Memberships
layout: docs
section: Community
section_order: 2
---

# Memberships

A Membership is what someone gets when they apply to join Garry's List. Reviewing applications and shepherding people through the approval flow is the main job of this section.

## Membership status

Every membership is in one of these states:

| Status | What it means |
|---|---|
| **Draft** | Application started but not yet submitted. The person is still filling it in. |
| **Applied** | Submitted. Waiting for an admin to review. |
| **Approved** | Admin said yes. The user now has to pay through Stripe to activate. |
| **Active** | Stripe payment complete. They are a verified, paying member. |
| **Expired** | Stripe subscription lapsed. (Set manually by an admin — there is no auto-expiry job.) |
| **Rejected** | Admin said no. The applicant can re-apply. |
| **Archived** | Paused / shelved. Can be unarchived back to Applied. |
| **Blocked** | Membership is blocked (usually because the user was blocked). The prior status is remembered for restoration. |

## Common tasks

- **[Reviewing applications](/admin/docs/memberships/reviewing)** — The day-to-day approval flow.
- **[Welcome emails](/admin/docs/memberships/welcome-emails)** — Batch generation and sending.
- **[Outreach (v2)](/admin/docs/memberships/outreach)** — The conversational onboarding flow for v2 members.

## The index page

Open **Admin → Memberships**. The default view is **Applied** — applications waiting for review. Tabs across the top:

- **Applied** (default) — pending applications
- **Review Mode** — opens a richer side-by-side review interface
- **Draft** — incomplete applications
- **Approved** — approved but not yet paid
- **Active** — paying members
- **Rejected** — declined applications

Each row has buttons that depend on the row's status:

- **View** — Open the membership detail page
- **Re-score** — Re-run AI affinity scoring
- **Move to Applied** (drafts only)
- **Reject** (applied only)
- **Review to Approve** (applied only) — opens the review interface
- **Unapprove** (approved only) — sends back to Applied
- **Grant Lifetime** (approved or active, non-lifetime only)

## Things that don't exist (yet)

So you don't go looking for them:

- **No "Approve + Invite" button.** Approve and Activate are separate. Approve grants membership; the user activates by paying through Stripe.
- **No "Waitlist" status.** Use Archive instead.
- **No automatic "Expired" transition.** Memberships don't expire on their own — an admin moves them.
- **No 1–5 star rating on applications.** Star ratings are user-level (in the User Notes widget on the [user page](/admin/docs/users)), not membership-level.
- **No bulk approve / reject.** Each application is decided on its own. The "batch" buttons are only for email generation and sending.
