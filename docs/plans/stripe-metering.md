# Plan: Credit metering + Stripe billing

## Why

`$200/brain/mo` ships today but inference is uncapped — every call we proxy upstream comes out of the platform key with no per-customer accounting. The bigger a customer's appetite, the worse our margin. Two things have to land before that becomes a real business risk:

1. **A bounded allowance** the customer's subscription buys them per cycle, with a clear "you're out" moment.
2. **A way to keep using the brain past that moment** that's pre-paid (no surprise invoices), customer-controllable (auto-recharge with a hard-pause switch), and reasonably fraud-resistant.

The data foundation is partly already there — `inference_usage` rows record every call and `inference_keys` separates platform vs customer-paid attribution (see [inference-keys.md](inference-keys.md)). Two earlier prototypes (`add_inference_caps_to_entitlements`, `drop_inference_caps`, and an `inference_pricing` table that was created+dropped) suggest the shape was iterated on and not landed. This plan picks up where that left off with a model that fits the now-decided pricing ($200/mo + $100 allowance + $100 packs).

## What we're building

### Two buckets, two behaviors

| Concept | Lives on | Resets each cycle? | Scope |
|---|---|---|---|
| **Allowance** | `harness_entitlements.allowance_cents` (config) + `allowance_periods.allowance_cents` (snapshot) | Yes — snaps to config value when each new period mints | Per brain |
| **Customer credits** | `orgs.customer_credits_cents` (cache) + `credit_transactions` (ledger) | No — rolls forward forever | Per org |

Inference consumes **allowance first**, falls through to **customer credits** when the active period is exhausted. When both are zero the brain pauses (or, if `auto_recharge_enabled = true`, fires an off-session `$100` charge first).

### Three-tier rollup

Same data, three granularities, each with a clear job:

```
inference_usage   →   inference_daily   →   allowance_periods
(per call)            (per day per          (per cycle per
                       entitlement)          entitlement)
```

- **`inference_usage`** (already exists, augmented) — granular per-call event log. Audit truth. Stamp every row with `allowance_period_id`, `paid_from`, `cost_cents`.
- **`inference_daily`** (new) — date-grouped rollup. Unlocks daily revenue recognition, non-30-day billing cycles, analytics charts. `(date, entitlement_id)` unique, atomic UPSERT.
- **`allowance_periods`** (new) — per-cycle aggregate. Hot-path read: "is this brain over allowance?" One row per (entitlement, billing cycle).

### Customer-credits side

A separate ledger because customer credits aren't consumed at the same granularity (a `$100` deposit is one event; the corresponding $0.03 consumes live in `inference_usage`):

- **`orgs.customer_credits_cents`** — running-balance cache.
- **`credit_transactions`** (new) — ledger of **deposits and refunds only**. Consumption rows would dup `inference_usage` (which already carries `paid_from = :customer_credits` for the right calls).

### Stripe primitives we lean on

- Stripe Checkout (existing) for the subscription + add a new flow for one-time pack purchase.
- Stripe Customer Portal at `/workspace/orgs/:id/billing/portal` — zero UI for "update card / cancel / download invoices."
- SetupIntent saved at Checkout → reused for off-session auto-recharge PaymentIntents.
- Stripe Radar (default rules, free tier).
- Webhooks for `invoice.paid`, `invoice.upcoming`, `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.requires_action`, `charge.dispute.created`, `customer.subscription.deleted`, `customer.subscription.updated`.

## Vocabulary

These names thread through DB columns, module names, customer copy, Stripe SKU names — keep consistent:

| Term | Meaning |
|---|---|
| **allowance** | Monthly grant from the plan. Resets per cycle. Per brain. |
| **customer credits** | Customer-purchased credit. Rolls forward. Per org. Matches `customer_keys` (BYOK) naming. |
| **credit pack** | A `$100` SKU the customer buys to top up `customer_credits`. |
| **auto-recharge** | Off-session purchase of a credit pack when balance falls below `auto_recharge_below_cents`. |
| **credit** | Generic unit (cents). Either bucket. |
| **period** | A billing cycle. `period_start_at` and `period_end_at` come from Stripe's subscription cycle. |

Customer copy says **"credits"** plain, no "customer credits" qualifier — the customer doesn't need to disambiguate any more than they'd call their API key a "customer key."

See [docs/slang.md](../slang.md) for the broader internal-vs-customer-facing vocabulary rules. "Mothership," "harness," `paid_from`, raw status atoms — none of this reaches customer surfaces.

## Schema

### New tables

```sql
CREATE TABLE allowance_periods (
  id                     BIGSERIAL PRIMARY KEY,
  entitlement_id         BIGINT NOT NULL REFERENCES harness_entitlements(id) ON DELETE RESTRICT,
  period_start_at        TIMESTAMPTZ NOT NULL,
  period_end_at          TIMESTAMPTZ NOT NULL,
  allowance_cents        INTEGER NOT NULL,           -- snapshot at period mint
  consumed_cents         INTEGER NOT NULL DEFAULT 0, -- the only mutable column
  stripe_invoice_id      TEXT,                       -- the invoice this period was paid by (nullable for pre-pay states)
  inserted_at            TIMESTAMPTZ NOT NULL,
  updated_at             TIMESTAMPTZ NOT NULL,
  UNIQUE(entitlement_id, period_start_at)
);

CREATE INDEX allowance_periods_entitlement_active ON allowance_periods (entitlement_id, period_end_at);

CREATE TABLE inference_daily (
  id                     BIGSERIAL PRIMARY KEY,
  date                   DATE NOT NULL,
  entitlement_id         BIGINT NOT NULL REFERENCES harness_entitlements(id) ON DELETE RESTRICT,
  allowance_period_id    BIGINT REFERENCES allowance_periods(id) ON DELETE RESTRICT,  -- nullable for historical
  cost_cents             INTEGER NOT NULL DEFAULT 0,    -- sum of inference_usage.cost_cents for this (date, entitlement)
  call_count             INTEGER NOT NULL DEFAULT 0,
  inserted_at            TIMESTAMPTZ NOT NULL,
  updated_at             TIMESTAMPTZ NOT NULL,
  UNIQUE(date, entitlement_id)
);

CREATE INDEX inference_daily_period ON inference_daily (allowance_period_id);

CREATE TABLE credit_transactions (
  id                     BIGSERIAL PRIMARY KEY,
  org_id                 BIGINT NOT NULL REFERENCES orgs(id) ON DELETE RESTRICT,
  kind                   TEXT NOT NULL,    -- 'purchased' | 'auto_recharged' | 'refunded' | 'admin_grant'
  amount_cents           INTEGER NOT NULL, -- positive for deposits, negative for refunds
  source                 TEXT NOT NULL,    -- 'stripe_checkout' | 'stripe_off_session' | 'stripe_refund' | 'ministry'
  stripe_payment_intent_id TEXT,           -- when applicable
  stripe_charge_id       TEXT,             -- for refund correlation
  idempotency_key        TEXT NOT NULL,    -- 'pi_:<id>' | 'recharge:<org>:<minute_bucket>' | etc.
  metadata               JSONB NOT NULL DEFAULT '{}',
  inserted_at            TIMESTAMPTZ NOT NULL,
  UNIQUE(idempotency_key)
);

CREATE INDEX credit_transactions_org ON credit_transactions (org_id, inserted_at DESC);

CREATE TABLE stripe_webhook_events (
  stripe_event_id        TEXT PRIMARY KEY,
  event_type             TEXT NOT NULL,
  processed_at           TIMESTAMPTZ NOT NULL,
  raw_event              JSONB NOT NULL
);
```

### Column additions

```sql
ALTER TABLE orgs
  ADD COLUMN customer_credits_cents       INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN auto_recharge_enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN auto_recharge_below_cents    INTEGER NOT NULL DEFAULT 2000,    -- $20
  ADD COLUMN fraud_hold_until             TIMESTAMPTZ,                       -- 72h post first invoice.paid
  ADD COLUMN credit_frozen                BOOLEAN NOT NULL DEFAULT FALSE,    -- set on dispute, manually cleared
  ADD COLUMN credit_frozen_reason         TEXT;

ALTER TABLE harness_entitlements
  ADD COLUMN allowance_cents INTEGER;     -- nullable; defaults to plan.inference.allowance_cents at provision
                                          -- non-null = per-entitlement override (VIP/comp)

ALTER TABLE inference_usage
  ADD COLUMN allowance_period_id BIGINT REFERENCES allowance_periods(id) ON DELETE RESTRICT,
  ADD COLUMN paid_from           TEXT,    -- 'allowance' | 'customer_credits' | 'platform'
  ADD COLUMN cost_cents          INTEGER; -- stamp at write time (see "cost stamping" below)
```

### Drop

```sql
ALTER TABLE harness_entitlements DROP COLUMN threshold_cents;
```

Old semantics ("ceiling beyond which we pause this brain") replaced by the new model. Already prototyped + dropped once (`add_inference_caps_to_entitlements` → `drop_inference_caps`); this is the third attempt with the right shape.

### Plan frontmatter

```yaml
# priv/plans/explorer/plan.md
inference:
  allowance_cents: 10000   # $100/mo
```

Replaces the existing `inference.threshold_cents` key on the plan.

### Stripe SKUs

- `plan_explorer_20000` — existing $200/mo recurring Price. Unchanged.
- **`credit_pack_10000`** — new $100 one-time Price. Created via `Billing.Stripe.ensure_credit_pack_price/0` on first reference (find-or-create against `lookup_key`). Customer's Stripe receipt says "Credits — $100.00."

## Hot path

Every inference proxy success runs **one Ecto.Multi** with three writes. If any fails, all roll back.

```elixir
def record_call(harness, call_meta, cost_cents) do
  Multi.new()
  |> Multi.run(:period, fn _, _ ->
    Credits.current_period_for(harness)   # find-or-mint
  end)
  |> Multi.insert(:usage, fn %{period: period} ->
    Usage.changeset(%Usage{}, attrs(harness, call_meta, cost_cents, period))
  end)
  |> Multi.run(:daily, fn _, %{period: period, usage: usage} ->
    # ON CONFLICT (date, entitlement_id) DO UPDATE SET cost_cents = inference_daily.cost_cents + EXCLUDED.cost_cents, call_count = inference_daily.call_count + 1
    Credits.upsert_daily(harness, usage.inserted_at, cost_cents, period)
  end)
  |> Multi.run(:debit, fn _, %{period: period, usage: usage} ->
    # Atomic deduct: allowance first, fall through to customer_credits
    # Returns {:ok, %{paid_from: :allowance | :customer_credits, ...}}
    Credits.debit(period, harness.org_id, cost_cents)
  end)
  |> Repo.transaction()
end
```

`Credits.debit/3` does the bucket-priority logic atomically:

```sql
-- Try allowance first
UPDATE allowance_periods
   SET consumed_cents = consumed_cents + $cost
 WHERE id = $period_id AND consumed_cents + $cost <= allowance_cents
RETURNING id;

-- If 0 rows affected, try customer credits
UPDATE orgs
   SET customer_credits_cents = customer_credits_cents - $cost
 WHERE id = $org_id AND customer_credits_cents >= $cost
RETURNING customer_credits_cents;
```

Returns `{:ok, :allowance}` / `{:ok, :customer_credits, new_balance}` / `{:error, :insufficient_credit}`.

### Cost pre-flight policy

Per the constraint that we only know cost *after* the call: **pessimistic with a $0.10 minimum**. Before forwarding to upstream, require the entitlement to be able to charge at least `10` cents from allowance + customer credits. The actual cost gets deducted post-response.

Trade-off: a call that would cost $0.04 fails if the customer has $0.05 left. Acceptable for V1 — pause is the right outcome at near-zero balance anyway. Revisit if we see customer complaints.

### Period mint + rollover gap

Two triggers create an `allowance_periods` row:

1. **Eager (preferred)**: `invoice.upcoming` webhook fires ~3 days before period end. We mint the next period with `allowance_cents` snapshotted from the entitlement, `consumed_cents = 0`, `stripe_invoice_id = invoice.id`. It exists but is "future" — `period_start_at` hasn't arrived yet.
2. **Reactive (fallback)**: `invoice.paid` lands. If the period already exists from step 1, we mark it paid. If it doesn't (`invoice.upcoming` missed), we mint it now.

At inference time, `Credits.current_period_for/1` does:

```sql
SELECT * FROM allowance_periods
 WHERE entitlement_id = ? AND period_start_at <= now() AND period_end_at > now()
 ORDER BY period_start_at DESC LIMIT 1
```

If no row matches (the rollover gap):
- If a row exists where `period_end_at <= now()` AND its successor is paid (`stripe_invoice_id` references a paid invoice) — advance into the new period eagerly.
- Otherwise, treat as "subscription unpaid" → fall through to customer_credits only.

### Auto-recharge

Triggered inside `Credits.debit/3` (after a successful customer_credits debit) when `new_balance < auto_recharge_below_cents`:

1. Enqueue an Oban job `Workers.AutoRechargeOrg` with `org_id` and `bucket_key = "recharge:#{org.id}:#{div(unix_now, 60)}"`.
2. The job:
   - Checks `auto_recharge_enabled = true`
   - Checks `fraud_hold_until < now()`
   - Checks rate limit (max 3 successful recharges per org per 24h)
   - Idempotency: `INSERT credit_transactions (idempotency_key = bucket_key) ON CONFLICT DO NOTHING`. If the conflict fires, another worker already started this recharge — bail.
   - Creates an off-session PaymentIntent with `confirm: true`, `payment_method` from saved customer
   - On `payment_intent.succeeded` webhook: bumps `orgs.customer_credits_cents` and updates the `credit_transactions` row
   - On `requires_action`: webhook handler marks the row + queues a customer email with the confirmation link
   - On `payment_failed`: webhook handler clears the in-flight row, sets a back-off flag, notifies

## Webhooks

All handled by `GBrainWeb.Billing.WebhookController`. Every handler is:

```elixir
def handle_event(%{"id" => event_id, "type" => type} = event) do
  Repo.transact(fn ->
    case Repo.insert(StripeWebhookEvent.changeset(%StripeWebhookEvent{}, %{
      stripe_event_id: event_id,
      event_type: type,
      raw_event: event
    })) do
      {:ok, _} -> dispatch(type, event)
      {:error, %{errors: [stripe_event_id: {"has already been taken", _}]}} -> :duplicate
    end
  end)
end
```

Unique constraint on `stripe_event_id` provides the idempotency. Duplicate delivery → no-op.

Events we handle:

| Event | Handler effect |
|---|---|
| `invoice.upcoming` | Mint next `allowance_periods` row (eager). |
| `invoice.paid` | Mark the next period as funded; ensure exists if `upcoming` missed; on first paid invoice for an org, set `fraud_hold_until = now() + 72h`. |
| `invoice.payment_failed` | Mark entitlement as past_due. After grace, brain pauses (still serves UI, just no inference). |
| `payment_intent.succeeded` (top-up / auto-recharge) | Update the matching `credit_transactions` row + bump `orgs.customer_credits_cents` atomically. |
| `payment_intent.requires_action` | Mark transaction as requiring 3DS, send email with confirmation link, leave balance untouched. |
| `payment_intent.payment_failed` | Mark transaction failed; if it was an auto-recharge, set back-off flag (no auto-recharge attempts for 24h). |
| `charge.dispute.created` | Set `orgs.credit_frozen = TRUE` with reason; alert ops; halt all inference + auto-recharge. |
| `customer.subscription.deleted` | Stop minting new periods. Current period remains valid through `period_end_at`. |
| `customer.subscription.updated` | Re-read sub state; if plan changed (future), pin the new `allowance_cents` to the entitlement. |

## Fraud guards

1. **72-hour hold on auto-recharge** for new customers. `fraud_hold_until` set on first paid sub invoice. During the hold, balance hitting `$0` always pauses — no off-session charge.
2. **Velocity cap**: max 3 successful auto-recharges per org per 24h. Past that, pause + ops alert.
3. **Off-session 3DS step-up** handled via `payment_intent.requires_action` webhook + emailed confirmation link. Unconfirmed = not deposited.
4. **Dispute freeze**: any `charge.dispute.created` → `orgs.credit_frozen = TRUE`. Cleared manually after review.
5. **CVC/AVS rejection at checkout** (Stripe enforces). Don't bypass via the API.
6. **Per-call hard cap** (defense in depth): the inference proxy's max cost per single call. Set conservatively (e.g., $5). A single call can't drain a fresh pack.

## Admin panel views

New surfaces under `/ministry/*` (operator-facing) so we can see what's happening per instance.

### Per brain (`/ministry/harnesses/:id/billing`)

- **Current period card**: allowance, consumed, remaining, period_start/end, plan source (config vs admin-override).
- **Daily usage chart**: last 60 days of `inference_daily.cost_cents` for this entitlement. Bar chart + raw table.
- **Period history**: all `allowance_periods` rows DESC by `period_start_at`. Allowance, consumed, percent-of-allowance, mint time, paid status (linked to Stripe invoice).
- **Recent call log**: latest 100 `inference_usage` rows. Provider, model, tokens, cost, paid_from, status.

### Per org (`/ministry/orgs/:id/billing`)

- **Customer credits card**: balance, auto-recharge toggle, threshold, fraud_hold_until, credit_frozen flag.
- **Credit transactions log**: every row in `credit_transactions` DESC. Kind, cents, source, Stripe IDs (linked to Stripe Dashboard).
- **Subscription state**: pulled live from Stripe (cached), status + next invoice + payment method preview.
- **Cross-brain rollup**: org-wide consumption this cycle (sum of allowance + customer_credits usage across all harnesses).

### Org list (`/ministry/orgs`)

Sortable table:
- Total spend this cycle
- Customer credits balance
- Days since last activity
- Auto-recharge state
- Credit-frozen flag
- Click row → org billing page above

### Operator tools

- `mix gbrain.billing.audit ORG=<id>` — reconcile `orgs.customer_credits_cents` vs `credit_transactions` sum; report drift.
- `mix gbrain.billing.grant ORG=<id> CENTS=<n>` — admin grant, writes a `credit_transactions` row with `kind: :admin_grant, source: :ministry`.
- `mix gbrain.billing.freeze ORG=<id>` / `mix gbrain.billing.unfreeze ORG=<id>` — toggle `credit_frozen` from CLI.

## Module structure

```
lib/gbrain/credits/
├── credits.ex                  # public context (grant_allowance, debit, purchase_pack, etc.)
├── allowance_period.ex         # Ecto schema
├── inference_daily.ex          # Ecto schema (could live under inference/ instead)
├── credit_transaction.ex       # Ecto schema
└── auto_recharge_policy.ex     # pure: should this attempt recharge? velocity / fraud_hold checks

lib/gbrain/workers/
├── auto_recharge_org.ex        # Oban worker
└── credit_reconciliation.ex    # nightly drift audit

lib/gbrain_web/controllers/billing/
├── checkout_controller.ex      # existing — extend with credit_pack flow
├── portal_controller.ex        # existing — Stripe Customer Portal redirect
└── webhook_controller.ex       # new — Stripe webhooks endpoint

lib/gbrain_web/live/ministry/
├── org_billing_live.ex         # new
├── harness_billing_live.ex     # new
└── orgs_index_live.ex          # extend with billing columns

lib/gbrain_web/live/workspace/
└── org_billing_live.ex         # customer-facing billing page
```

`GBrain.Credits` is the new context. Owns the multi-write hot path, debit ordering (allowance → customer_credits), grant_allowance on invoice.paid, purchase_pack on payment_intent.succeeded, auto-recharge eligibility logic.

## Phased build order

Each phase is one PR, one set of atomic commits, ends in a green CI run.

### Phase 1 — Schema + Credits context skeleton

- Migration: new tables (`allowance_periods`, `inference_daily`, `credit_transactions`, `stripe_webhook_events`).
- Migration: column additions on `orgs`, `harness_entitlements`, `inference_usage`.
- Migration: drop `harness_entitlements.threshold_cents` (irreversible; existing data already null per the prior `drop_inference_caps` cycle).
- Ecto schemas + changesets.
- `GBrain.Credits.debit/3` implementation, no auto-recharge yet.
- Plan frontmatter parser picks up `inference.allowance_cents`.
- Tests:
  - Allowance bucket drained first, then customer_credits, then `:insufficient_credit`.
  - Atomic deduct under concurrent calls (no lost updates, no negative balance).
  - Period boundary: rows beyond `period_end_at` don't get matched as current.
  - `inference_daily` UPSERT under concurrent calls.

### Phase 2 — Hot path wired into inference proxy

- Inference proxy stamps `cost_cents`, `paid_from`, `allowance_period_id` on every `inference_usage` row at write time.
- Pre-flight check: $0.10 minimum balance, else 402 with "out of credit."
- Reconciliation Oban job: nightly compare `SUM(inference_daily.cost_cents)` vs `allowance_periods.consumed_cents` and `SUM(inference_usage.cost_cents)` per period; report drift.
- Tests:
  - Successful call records to all three tables in one transaction.
  - Failed pre-flight returns 402 + structured error body; no row written.
  - Reconciliation job detects an injected drift.

### Phase 3 — Webhook plumbing + period grant on invoice.paid

- `WebhookController` + idempotent dispatch via `stripe_webhook_events`.
- `invoice.upcoming` handler mints next `allowance_periods` row eagerly.
- `invoice.paid` handler marks period as paid, sets `fraud_hold_until` on first invoice.
- `invoice.payment_failed` handler marks entitlement past_due.
- `customer.subscription.deleted` handler stops minting new periods.
- Tests:
  - Duplicate event delivery → no-op (idempotency).
  - `invoice.upcoming` mints with correct snapshot from entitlement allowance_cents (config) or plan default.
  - First invoice.paid sets `fraud_hold_until`; subsequent ones don't.

### Phase 4 — Manual credit pack purchase via Stripe Checkout

- New route `POST /workspace/orgs/:id/billing/topup` → starts Stripe Checkout in `payment` mode with the `credit_pack_10000` Price.
- `payment_intent.succeeded` webhook handler bumps `orgs.customer_credits_cents` and writes `credit_transactions` row (idempotency_key = `pi_:<id>`).
- `payment_intent.payment_failed` handler — no state change, just log.
- Customer-facing button on the workspace billing page.
- Tests:
  - Successful checkout deposits to balance + writes ledger row.
  - Duplicate webhook → no double-deposit.

### Phase 5 — Auto-recharge

- `Workers.AutoRechargeOrg` Oban worker.
- Triggered from `Credits.debit/3` when `new_balance < auto_recharge_below_cents`.
- Off-session PaymentIntent against saved PM.
- `payment_intent.requires_action` handler queues 3DS confirmation email.
- `payment_intent.payment_failed` handler sets 24h back-off.
- Velocity cap (3/24h).
- Tests:
  - Auto-recharge skipped during fraud_hold.
  - Velocity cap blocks 4th attempt in 24h.
  - Concurrent debits don't fire two recharges (idempotency_key on bucket_key collides).
  - requires_action → no balance bump until customer confirms.

### Phase 6 — Customer-facing billing page

- `/workspace/orgs/:id/billing` LiveView.
- Shows: current period allowance + remaining, customer credit balance, auto-recharge toggle + threshold input, recent activity (period history + credit transactions), "Top up" button, "Manage subscription" link → Stripe Portal.
- Out-of-credit flash in chat: "Top up to keep going" → links here.
- Tests:
  - Toggle persists to `auto_recharge_enabled`.
  - LiveView updates on PubSub broadcast when balance changes.

### Phase 7 — Ministry (admin) views

- `/ministry/harnesses/:id/billing` — per-brain view (current period card + daily chart + period history + recent calls).
- `/ministry/orgs/:id/billing` — per-org view (customer credits card + transactions log + Stripe sub state + cross-brain rollup).
- Extend `/ministry/orgs` index with spend / balance / activity columns.
- Mix tasks: `gbrain.billing.audit`, `gbrain.billing.grant`, `gbrain.billing.freeze`, `gbrain.billing.unfreeze`.
- Tests:
  - LiveView renders period rows in correct order.
  - Mix task writes credit_transactions row with `:admin_grant` kind.

## Open questions

These don't block the plan but should be settled before the relevant phase:

- **Refund policy.** When a customer disputes their $200 subscription charge, do we revoke the granted allowance? If they've already consumed it, do we let `consumed_cents > allowance_cents` go negative, or write it off?
- **Subscription cancellation grace.** When `customer.subscription.deleted` fires, do we let the brain run to `period_end_at` (Stripe's "cancel at period end" default) or pause immediately?
- **Email cadence.** Out-of-credit, requires_action, dispute notice, low-balance warning — how chatty? Need a single "billing notifications" preference rather than per-event.
- **Customer credit display in the chat UI itself.** A subtle balance pill? An out-of-credit banner only? TBD per design pass.
- **Plan-change UX.** Not a launch concern (we have one plan), but when a second tier ships, what does mid-cycle change look like?

## Deferred for V1

- Plan upgrade/downgrade flow (manual support handles tier changes until there are tiers).
- Annual / 90 / 180 / 360-day billing cycles (schema-compatible; UX is separate scope).
- Coupons / promo codes / trials.
- Stripe Tax.
- Multi-currency.
- Per-user (not per-org) usage attribution inside an org.
- Customer-facing daily usage chart (admin has it; customer doesn't need it yet).
- Materialized view for `inference_daily` (current GROUP BY is fast enough at our volume).
- Org-level customer credits being shared *across* orgs in a future "company has many orgs" hierarchy. Not a thing today.

## Things we already learned (read these before starting)

- `add_inference_caps_to_entitlements` → `drop_inference_caps` migration cycle exists in `priv/repo/migrations/`. Read both diffs before writing the new schema — that was the first attempt at this problem and the team had reasons for ripping it out.
- `create_inference_usage_and_pricing` → `drop_inference_pricing_table` — a per-model `inference_pricing` table was prototyped and dropped in favor of code-side `Inference.Pricing` constants. Stay there; don't add the table back unless prices need DB-level history.
- [inference-keys.md](inference-keys.md) — describes `cost_cents` + `price_cents` columns on `inference_usage` that were planned but not landed. Phase 2 of this plan adds `cost_cents`. `price_cents` (cost × markup) is deferred until we have margin.

## How this plays with the no-internal-jargon rule

Customer-facing strings never say "allowance_period", "customer_credits", "paid_from", "credit_pack_10000", "fraud_hold". The UI says **"credits"**, **"allowance"**, **"resets May 18"**, **"add credits"**, **"low balance"**, **"verification needed"**. See [docs/slang.md](../slang.md) and the `feedback_no_internal_jargon_in_ui` memory entry. PR reviewers should grep templates + LiveView render functions for the internal terms before merging each phase.
