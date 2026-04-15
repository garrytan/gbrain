# Event Webhook Review — Fix Plan

## Problem

ActBlue webhooks for event ticket purchases land in an admin "needs attention" inbox, but the inbox is read-only: the only action is "Mark resolved," which clears the row without doing anything. As a result:

1. **Non-members and unknown buyers who pay get nothing.** A shadow user is created (`discovered_via: "actblue_webhook"`) but no `EventInvitation` is ever created for them.
2. **Event counts lie.** `confirmed_count` is `event_invitations.confirmed.count`, which excludes every shadow/non-member/custom-amount/at-capacity case. The organizer sees a number smaller than the number of people who actually paid.
3. **Multi-ticket purchases are invisible.** `ParsedPayment` flattens an order to a single amount and single donor — line-item quantity is discarded. One person buying three tickets looks identical to one person buying one.
4. **There's no way to see who's a member** in the event attendee list, so organizers can't tell at a glance who belongs and who was comped in through a webhook edge case.

Three production incidents worth of "Mark resolved" clicks have produced zero seats, zero decisions, and a lot of mystery.

## Goals

- Every paying attendee shows up in the event's people list, regardless of member status.
- The confirmed count reflects real paid seats, including multi-ticket orders.
- Organizers can act on webhook edge cases in one click from the event admin page.
- Member status is visible next to every name.
- No speculative structure — we don't design for multi-ticket payload shapes we haven't seen yet.

## Non-goals

- Per-seat attendee editing, guest name capture, seat assignment.
- Tier picker, capacity override UI, refund automation. (Covered by the same three-button review flow.)
- Changes to the `ActblueWebhookEvent` audit log — it stays as the raw-payload record, untouched.
- Changes to the member-side event page. This is admin-side only.

## Design

### Data model

Three columns added to `event_invitations`:

```ruby
add_column :event_invitations, :seats, :integer, default: 1, null: false
add_column :event_invitations, :needs_review, :boolean, default: false, null: false
add_column :event_invitations, :review_reason, :string  # enum below
add_index  :event_invitations, :needs_review, where: "needs_review = true"
```

**Why `needs_review` is separate from `status`:** status tracks RSVP state (`awaiting_reply | confirmed | declined`). "Needs admin attention" is a moderation concept that's orthogonal — a confirmed invitation could still need review, and status queries like `confirmed.sum(:seats)` stay clean. This was the explicit architecture decision in plan review.

`review_reason` is a string-backed enum with values: `shadow_user`, `non_member`, `custom_amount`, `at_capacity`, `repeat_purchase`. The view formats the human-readable reason from the enum value so copy changes don't require a processor deploy.

No seat rows, no purchaser link, no guest tables, no `seat_index`. The invitation *is* the purchaser; they are always attending; `seats` is how many people they're bringing in total (including themselves).

### Processing flow

```
ActBlue webhook
      │
      ▼
 find user by email (primary or linked)
      │
      ├── member ────────► status: awaiting_reply → confirmed
      │                    needs_review: false
      │                    seats: 1 (parser sets, bumped later per case)
      │                    → counted immediately
      │
      ├── non-member ────► status: awaiting_reply
      │    (user exists    needs_review: true
      │     but no         review_reason: non_member
      │     active         → NOT counted until admin confirms
      │     membership)
      │
      └── unknown ───────► shadow user created via ContactDiscoveryService
           email           status: awaiting_reply
                           needs_review: true
                           review_reason: shadow_user
                           → NOT counted until admin confirms
```

Four of the existing bail-out match statuses now create invitations with `needs_review: true`:
- `unmatched_no_user` → shadow invitation, reason `shadow_user`
- `unmatched_non_member` → invitation on existing user, reason `non_member`
- `custom_amount` → invitation at paid amount (`tier_name: "Custom"`), reason `custom_amount`
- `at_capacity` → invitation recorded, reason `at_capacity`

Additionally, a new path the old processor didn't handle:
- **Repeat purchase** — second distinct receipt for the same `(event, user)` pair. The current processor rejects this as `failed`. Under the new plan, it keeps the existing invitation but sets `needs_review: true`, `review_reason: repeat_purchase`, and appends the new receipt to the audit log. The review UI exposes an editable `seats` field so the organizer can confirm how many people the second payment represents.

The `ActblueWebhookEvent.match_status` field keeps its existing values for audit-log clarity, but the *decision surface* moves from the webhook inbox to the event page, where organizers already live.

### Multi-ticket handling without knowing the payload shape

We don't know yet how ActBlue encodes "Alice bought 3 tickets" in a webhook. We design around that with no heuristic:

- **Parser today:** `seats: 1` for every payment. Correct for every single-ticket purchase, which is every purchase until we see otherwise.
- **Soft signal, not a review flag:** if `amount_cents > tier_price_cents`, log `[ActbluePaymentProcessor] amount ($X) > tier ($Y) — possible overpayment or multi-ticket` so it's greppable in logs. Do *not* set `needs_review`. Civic donors overpay routinely and we don't want to add organizer friction for a case that's probably more common than real multi-ticket purchases.
- **When we see a real multi-ticket webhook:** read one payload, find where quantity lives, update the parser to carry it, set `seats:` from it. One-line parser change, no schema migration, no UI change.
- **Repeat-purchase still catches the other multi-ticket shape** — where someone pays for a second ticket in a separate transaction. That path uses `review_reason: repeat_purchase` (see above).

### Counts

```ruby
def confirmed_count
  event.event_invitations.confirmed.sum(:seats)
end

def needs_review_count
  event.event_invitations.where(needs_review: true).sum(:seats)
end
```

The event admin header shows: **"42 confirmed · 3 needs review"** so organizers see both the trustworthy number and the "you have decisions to make" signal. Both scopes are additive — a confirmed invitation is never in the review list, and review-list rows have no seat count in the confirmed total.

**N+1 safety:** the events index page may render multiple events at once. Both counts must be preloadable — either via a batched `GROUP BY event_id` in the presenter or by adding counter caches. First cut uses a single query with `includes(:event_invitations)` and computes per-event sums in Ruby; revisit if the index page slows down.

### Review UI

Every invitation where `needs_review: true` renders on the event admin page with:

- Name, email, amount paid, tier (or "Custom"), human-readable review reason derived from `review_reason`
- Editable **seats** number input — **only shown when `review_reason == repeat_purchase`**. For every other reason, seats is locked at 1 until the parser is updated.
- Buttons per reason:

| Review reason | Confirm | Merge into existing user |
|---|---|---|
| `shadow_user` | status → confirmed; attendee shows under placeholder's name with **Unknown** pill | ✓ — redirects to `/admin/users/:shadow_id/merge` (existing flow) |
| `non_member` | status → confirmed; membership not touched (paying guest) | — |
| `custom_amount` | status → confirmed at paid amount, `tier_name` stays "Custom" | — |
| `at_capacity` | status → confirmed; capacity override recorded in audit log | — |
| `repeat_purchase` | reads the editable `seats` input, saves, status → confirmed | — |

**No Decline button in v1.** Rows the organizer doesn't want to confirm simply sit in the review list. We'll add Decline + refund workflow the first time someone actually needs it — until then it's untested surface area. The controller's `declined` path still exists and still clears `needs_review`, it's just not exposed in the review UI; the existing invitation-status dropdown in the main members table still uses it.

Confirm is idempotent — `actblue_receipt_id` is already set when the invitation is created, so Confirm is a pure status flip with `needs_review: false`.

**Merge into existing user — no new code.** This button links to the existing admin merge UI at `/admin/users/:shadow_id/merge`, which uses `AccountMergeService` (`app/services/account_merge_service.rb:21`). That service already:
- Transfers `EventInvitation` via `DEDUP_TRANSFER` with `unique_on: [:event_id]` (line 62) — target's existing invitation to this event, if any, wins and the shadow's is dropped
- Adds the shadow's email as a `linked_email` on the target (Phase 5b)
- Sends merge notification emails
- Soft-deletes the shadow
- Writes an audit event
- Has drift-detection tests enforcing every FK is accounted for

After merge, the admin lands back on the event admin page; if the invitation is now on the target, they Confirm it there. If the target already had one, nothing further is needed. **Scope contribution: ~30 min** (button + return redirect), not 2 hours.

"Mark resolved" on the webhook inbox stays as an escape hatch for truly weird rows (failed parses, etc.) but is no longer the primary verb.

### Member status in the attendee list

On the event admin people list, every row gets a pill next to the name. Single source of truth is `User#event_display_status`:

| Pill | Meaning | Condition |
|---|---|---|
| **Member** | Approved + active | `membership.status ∈ [approved, active]` |
| **Applicant** | Account exists, application in flight | user exists, membership pending/in-review |
| **Non-member** | Account exists, no active membership | user exists, no membership or rejected |
| **Unknown** | Shadow user from webhook | `discovered_via == "actblue_webhook"` and never logged in |

Rendered via a shared `_member_pill.html.erb` partial so the review UI and the full attendee list agree. Pill colors follow `DESIGN.md` — earth tones, no card boxes, subtle pill backgrounds.

## Scope

| Step | Effort |
|---|---|
| Migration: `seats`, `needs_review`, `review_reason` columns + partial index | 15 min |
| `ActbluePaymentProcessor`: non-member, shadow, custom-amount, at-capacity paths create `needs_review` invitations; new repeat-purchase detection path; overpayment log line | 3 hrs |
| `confirmed_count` / `needs_review_count` presenter updates; audit all callers of `.confirmed.count` | 1 hr |
| `User#event_display_status` + `_member_pill.html.erb` partial | 1 hr |
| Review UI: list `needs_review` invitations on event admin page with Confirm / Decline per reason + Merge-into-user button for shadows + editable seats for repeat_purchase | half day |
| Merge button wiring — link to existing `/admin/users/:id/merge`, return redirect | 30 min |
| Member-status pills applied to full attendee list | 30 min |
| Tests: processor specs for each reason (including repeat-purchase), presenter specs, controller auth tests, system test for review flow + merge round-trip | half day |
| `docs/ACTBLUE_EVENT_TICKETING_PLAN.md` updates + this doc cross-reference | 30 min |

**Total: ~1.5 days.** Unchanged despite adding repeat-purchase handling — removing the custom merge code and the heuristic frees the budget.

## Testing

- Unit: `ActbluePaymentProcessor` specs for each path — member happy path, non-member, unknown/shadow, custom-amount, at-capacity, repeat-purchase (second receipt same user+event), overpayment soft-log (no review flag), idempotent replay of the same receipt. Cover `seats` default and `needs_review` + `review_reason` assignment on each.
- Unit: `EventShowPresenter#confirmed_count` sums seats correctly across mixed statuses; `needs_review_count` computed correctly; declining a review row frees its seats from both counts.
- Unit: `User#event_display_status` for each of the four states (member / applicant / non-member / unknown).
- Controller: auth tests on every new review action (`confirm`, `decline`) per `docs/SECURITY.md`. Merge button links to existing `/admin/users/:id/merge` which already has auth tests.
- System: organizer visits event admin → sees review row → clicks Confirm → count updates → row disappears from review list → pill shows correct state in attendee list.
- System: shadow merge round-trip — organizer clicks Merge → admin merge UI opens with shadow pre-selected as source → admin picks target → merge executes via `AccountMergeService` → organizer returns to event admin → invitation is now on target user (or gone if target already had one) → confirmed count reflects reality.
- System: repeat-purchase flow — second webhook for same user+event → review row appears with `review_reason: repeat_purchase` and editable seats → organizer sets seats=2 → Confirm → count bumps by delta.
- No eval changes (no prompt/LLM code touched).

## Migration safety

- `seats` backfilled by the `default: 1` on the migration; existing rows need no data migration.
- `needs_review` defaults to `false`; partial index only covers `true` rows so the index stays tiny.
- `review_reason` is nullable and additive.
- No enum values on `status` change — the status column is untouched.
- Processor changes are backward compatible with replayed webhooks: the `actblue_receipt_id` idempotency check still short-circuits on replay.

## Open questions

1. **Should `needs_review` invitations count toward event capacity?** Proposed: yes — they represent real money paid and real people arriving, and we want `at_capacity?` to trigger before the organizer over-confirms. If the organizer declines one, capacity frees up. Capacity check uses `(confirmed_count + needs_review_count)`.
2. **Should the member-status pill appear on the member-facing event RSVP page too?** Out of scope for this plan — admin-side only.

## NOT in scope

Explicitly deferred, with rationale:

- **Per-seat attendee names / guest editing** — wait for real multi-ticket payloads before designing the UI; out of scope for v1.
- **Custom tier picker / refund automation in review UI** — collapsed into Confirm/Decline + manual reconciliation. If we hit a case where this isn't enough, build it then.
- **Member-facing event RSVP changes (pills, etc.)** — admin-side only for v1.
- **Capacity override UI beyond the Confirm button** — the Confirm button on an `at_capacity` review row IS the override. No separate affordance.
- **`AccountMergeService` v2 / undo-merge UI** — existing service is sufficient; any improvements land in a separate PR.
- **Multi-ticket parser update** — parser continues to emit `seats: 1` until a real multi-ticket payload lands in staging and we can inspect it. Triggered by either (a) an organizer reporting a discrepancy or (b) the `amount > tier` log line firing.

## What already exists (reused, not rebuilt)

| Existing code | Role in plan |
|---|---|
| `ActblueWebhookEvent` (`app/models/actblue_webhook_event.rb`) | Raw audit log, untouched |
| `ActbluePaymentProcessor` (`app/services/actblue_payment_processor.rb`) | Extended, not replaced — happy path and receipt-idempotency kept |
| `ContactDiscoveryService.find_or_discover` | Shadow user creation, reused as-is |
| `EventInvitation#mark_paid!` | Receipt storage, reused |
| `find_or_create_by!` + `with_lock` + receipt-id idempotency | Proven pattern, reused |
| `AccountMergeService` (`app/services/account_merge_service.rb:21`) | Full shadow→real merge; handles `EventInvitation` dedup, linked emails, audit events |
| `Admin::UsersController#merge` + `_merge_preview.html.erb` | Existing merge UI, linked to from the new Merge button |
| `Admin::EventShowPresenter` | Extended with new count methods |
| `Event#at_capacity?` | Reused, recomputed against `confirmed + needs_review` totals |

## Failure modes

For each new codepath, one realistic production failure and whether the plan covers it:

| Path | Failure | Covered by plan? |
|---|---|---|
| Non-member path | User exists but `membership` association raises (data integrity bug) | **Partial** — processor wraps in `member?` check; if raise, currently no rescue. Add a narrow rescue around `member?` that treats raise as non-member. |
| Shadow path | `ContactDiscoveryService` raises (DB, validation); currently returns nil | **GAP** — current code returns nil, caller can't create an invitation without a user. New plan: on nil, fall back to the existing `unmatched_no_user` bail-out path (log + webhook row, no invitation), so the admin still has the raw webhook row in the inbox. Add test. |
| Custom amount path | `tier_for` returns nil on a $0 amount (test/typo donation) | **Partial** — creates a $0 review row that's probably not worth admin attention. Suggest: if amount < minimum tier price, log and skip the review row (still logged in webhook inbox). |
| At-capacity path | Capacity check races with another confirmation | **Already covered** by existing `with_lock`; `at_capacity?` is re-checked inside the lock. |
| Repeat-purchase path | Two webhooks arrive concurrently for the same user+event | **GAP** — existing retry logic handles `find_or_create_by` race, but which receipt "wins" as the stored `actblue_receipt_id` is undefined. Add a receipt-id collision test. Proposed: on repeat purchase, append new receipt to an audit log column; do NOT overwrite `actblue_receipt_id`. |
| Merge path | `AccountMergeService.execute!` raises mid-transaction | **Already covered** — service runs in a single DB transaction, rollback is automatic. Button flow redirects with a flash error on rescue. |
| `display_member_status` | User has no `membership` association loaded | **Covered** — method handles nil membership → `:non_member`. Unit tests cover all four states. |

**Critical gaps:** none silent. The repeat-purchase receipt-collision is the closest to silent but only in the concurrent edge case, and the audit log means it's recoverable.

## Parallelization strategy

| Step | Modules touched | Depends on |
|---|---|---|
| 1. Migration + model columns | `db/migrate/`, `app/models/event_invitation.rb` | — |
| 2. Processor rewrite | `app/services/actblue_payment_processor.rb` | 1 |
| 3. Presenter + count updates | `app/presenters/`, `app/models/event.rb` | 1 |
| 4. User#display_member_status + pill partial | `app/models/user.rb`, `app/views/admin/events/` | — |
| 5. Review UI (list + buttons) | `app/controllers/admin/`, `app/views/admin/events/`, `config/routes.rb` | 1, 2, 3 |
| 6. Merge button wiring | `app/views/admin/events/` | 4, 5 |
| 7. Attendee list pills | `app/views/admin/events/` | 4 |
| 8. Tests (all layers) | `test/` | 1, 2, 3, 4, 5 |

**Lane A** (model + processor, sequential): 1 → 2 → 3
**Lane B** (display layer, independent): 4 → 7
**Lane C** (UI, waits on A and B): 5 → 6
**Lane D** (tests, trails): 8

Launch A and B in parallel. When both merge, launch C. Tests (D) trail each lane — unit tests per lane, system tests at the end.

**Conflict flag:** Lanes A, B, and C all touch `app/views/admin/events/show.html.erb` eventually (for the review list, the pills, and the merge button). Sequence lanes B → C on that file, or split the view into partials (`_review_list.html.erb`, `_attendee_list.html.erb`) in step 4 so the lanes touch different files. Recommended: split into partials as part of step 4.

## References

- Current processor: `app/services/actblue_payment_processor.rb`
- Current webhook review inbox: `app/controllers/admin/actblue_webhook_events_controller.rb`
- Event admin presenter: `app/presenters/admin/event_show_presenter.rb`
- Shadow user creation: `app/services/contact_discovery_service.rb`
- Audit log model: `app/models/actblue_webhook_event.rb`
- Account merge: `app/services/account_merge_service.rb`
- Prior plan: `docs/ACTBLUE_EVENT_TICKETING_PLAN.md`

## GSTACK REVIEW REPORT

| Review | Trigger | Why | Runs | Status | Findings |
|---|---|---|---|---|---|
| CEO Review | `/plan-ceo-review` | Scope & strategy | 0 | — | — |
| Codex Review | `/codex review` | Independent 2nd opinion | 0 | — | — |
| Eng Review | `/plan-eng-review` | Architecture & tests (required) | 1 | CLEAR (PLAN) | 4 issues raised, 4 resolved interactively; 2 test gaps added to plan; 2 failure-mode gaps addressed |
| Design Review | `/plan-design-review` | UI/UX gaps | 0 | — | — |
| DX Review | `/plan-devex-review` | Developer experience gaps | 0 | — | — |

**UNRESOLVED:** 0
**VERDICT:** ENG CLEARED — ready to implement. Consider `/plan-design-review` if pill styling or review-row layout needs visual polish before shipping.

