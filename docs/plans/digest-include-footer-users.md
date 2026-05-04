# Digest audience: include footer-only / no-membership users

**Status:** Draft / investigation. No code changes yet.

## Problem

`digest_run #100` on prod sent to 4,474 users out of an actual eligible cohort
of ~5,806 (incl. 1,017 users with `email_frequency IN (daily, weekly)` who have
no `memberships` row — typically email-footer signups or legacy subscribers).
The "active" audience branch in `DigestGenerationService#eligible_users` uses
`joins(:membership)` (INNER JOIN), silently dropping anyone without a
membership row.

Cohort sizes from prod (read-only query):

| Cohort | Count |
|---|---|
| `audience: "active"` (current default — INNER JOIN) | 4,789 |
| `audience: "all"` (LEFT JOIN — what we want) | 5,806 |
| Footer-only / no-membership cohort | 1,017 |

## Per-email-type audit (UI screenshots below)

The "New Email Run" picker offers two paths: **Digest** (the broken one) and
**All other emails** (the generic builder). Findings:

| Email type | Code path | Includes no-membership users? |
|---|---|---|
| **Digest** | `DigestGenerationService#eligible_users(_, "active")` | **NO** — INNER JOIN |
| Generic blast: Members and Non-Members | `EmailRunRecipientResolver#membership_scope(["member","non_member"])` | yes — LEFT JOIN base |
| Generic blast: Non-Members only | same, `non_member` branch | yes — `memberships.id IS NULL OR status NOT IN (member statuses)` |
| Generic blast: Members only | same, `member` branch | n/a — members by definition have a membership |
| Save the Date (event-typed) | `save_the_date_scope` | yes — LEFT JOIN + `memberships.id IS NULL OR status NOT IN (rejected, expired)` |
| Waitlist Invite (event-typed) | `waitlist_invite_scope` | yes — LEFT JOIN + `memberships.id IS NULL OR status NOT IN (rejected, expired, applied)` |
| You Should Meet (event-typed) | `you_should_meet_scope` | yes — scoped to `event.event_invitations.confirmed` RSVPs (membership-agnostic) |
| Follow-up (event-typed) | resolver-driven | yes — same path as "Members and Non-Members" when chip used |

**Bottom line:** the bug is digest-only. Every other code path already does the
right thing for footer-only users.

## Unsubscribe respect

Both code paths already exclude unsubscribed users:

- Digest: `User.where(email_frequency: %w[daily weekly])` filters out anyone
  who set `email_frequency: "none"`.
- Generic / event-typed: `EmailRunRecipientResolver` applies
  `exclude_unsubscribed` (defaults `true`) and filters bounced/complained
  emails via `EmailEvent`.

No change needed here — but the fix should add explicit tests asserting that
a user with `email_frequency: "none"` is excluded regardless of audience
selection, to lock the behavior in.

## Plan

1. **Flip digest controller default** `admin/digests_controller.rb:33` —
   `audience: "active"` → `audience: "all"`. The `"all"` branch in
   `digest_generation_service.rb:222` already uses the correct LEFT JOIN.
2. **Make modal subscriber count match what gets sent** —
   `admin/email_runs_controller.rb#compute_subscriber_counts` (line 114)
   currently uses INNER JOIN. Switch to the LEFT JOIN form so the modal's
   "~N weekly subscribers" matches the actual send cohort.
3. **No changes to `EmailRunRecipientResolver`** — it already includes
   footer-only users in every relevant branch.
4. **Backward compat** — leave the `"active"` branch in `eligible_users` so
   regenerating an old digest_run keeps its original cohort. Only new runs
   default to `"all"`.
5. **Tests**:
   - `digest_generation_service_test.rb`: footer-only user is included under
     `"all"`; excluded under `"active"`; excluded when `email_frequency: "none"`.
   - `admin/digests_controller_test.rb`: `create` defaults to `audience: "all"`.
   - `admin/email_runs_controller_test.rb`: `compute_subscriber_counts[:weekly]`
     includes no-membership users.
   - `email_run_recipient_resolver_test.rb`: confirm `["member","non_member"]`
     and `["non_member"]` both include no-membership users; unsubscribed user
     excluded.

## UI Evidence

Screenshots taken locally on the dev server — `/admin/email_runs` "New Email
Run" picker walked through every type the admin can create. Attached to PR
description below this file's commit.
