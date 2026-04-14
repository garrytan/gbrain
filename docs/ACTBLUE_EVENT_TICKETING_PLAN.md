# ActBlue Event Ticketing — Implementation Plan

## Context

ActBlue handles the entire ticket selection + payment UI. We just need to: link invitees to the ActBlue form, sync payments back, and show admins who paid. No tier management on our side — tiers live on ActBlue.

## Data Model

### Single Migration

**`events` table:**
- `ticketing_mode` (string, default: `"free"`) — `"free"` or `"actblue"`
- `actblue_form_url` (string, nullable) — e.g. `https://secure.actblue.com/donate/garryslist-cancun`

**`event_invitations` table:**
- `payment_status` (string, default: `"unpaid"`) — `unpaid | paid | refunded`
- `actblue_receipt_id` (string, unique index) — idempotency key
- `actblue_tier_name` (string, nullable) — tier name from ActBlue (for display)
- `paid_at` (datetime)
- `amount_cents` (integer)

### Model Changes

**Event:**
- `ticketed?` method — `ticketing_mode == "actblue"`

**EventInvitation:**
- `paid?`, `mark_paid!(receipt_id:, amount_cents:, tier_name:)`

## RSVP Page Changes

For ticketed events, the RSVP page shows a "Get Tickets" button linking to `event.actblue_form_url?refcode=TOKEN` instead of the Yes/No confirm buttons. The refcode passes the RSVP token so ActBlue's webhook can match the payment back to the invitation. Decline button stays.

After payment syncs, revisiting the RSVP page shows confirmation with tier + amount.

## Webhook + CSV Sync

**Webhook** (`POST /webhooks/actblue`):
- `ActblueWebhooksController` — verify shared secret, parse JSON, delegate to processor
- `ActbluePaymentProcessor` — match refcode → invitation, mark paid + confirm

**CSV fallback** (admin):
- `ActblueCsvImportService` — parse ActBlue CSV export, match by refcode or donor email
- Reuses same `ActbluePaymentProcessor` per row
- Simple upload form on admin event page

## Admin UI

- `ticketing_mode` + `actblue_form_url` fields on event form
- Payment columns on invitation table (status, tier, amount)
- Revenue summary on event show page
- CSV upload button

## Key Files

| File | Change |
|------|--------|
| `db/migrate/new` | Add ticketing columns to events + invitations |
| `app/models/event.rb` | `ticketed?` method |
| `app/models/event_invitation.rb` | Payment fields, `mark_paid!` |
| `app/services/actblue_payment_processor.rb` | **New** — shared webhook/CSV processor |
| `app/services/actblue_csv_import_service.rb` | **New** — CSV parsing |
| `app/controllers/actblue_webhooks_controller.rb` | **New** — webhook endpoint |
| `app/controllers/admin/actblue_csv_imports_controller.rb` | **New** — CSV upload |
| `app/controllers/event_rsvps_controller.rb` | Load ActBlue URL for ticketed events |
| `app/views/event_rsvps/show.html.erb` | "Get Tickets" button for ActBlue events |
| `app/controllers/admin/events_controller.rb` | Permit new params, payment stats |
| `app/views/admin/events/show.html.erb` | Payment columns + revenue + CSV upload |
| `app/views/admin/events/_form.html.erb` | Ticketing mode + ActBlue URL fields |
| `config/routes.rb` | Webhook route + CSV import route |

## Commit Sequence

1. Migration (ticketing columns on events + invitations)
2. Models (Event + EventInvitation additions) + tests
3. ActbluePaymentProcessor + ActblueWebhooksController + tests
4. ActblueCsvImportService + admin CSV controller + tests
5. RSVP page changes (Get Tickets button) + tests
6. Admin UI (form fields, payment columns, revenue, CSV upload)

## Verification

1. Create event in admin with ticketing_mode "actblue" and form URL
2. Visit RSVP page — see "Get Tickets" button linking to ActBlue with refcode
3. Simulate webhook — verify invitation marked paid + confirmed
4. Upload test CSV — verify payments reconcile
5. Verify free events unchanged
6. `bin/test-lane` + `npm run test`
