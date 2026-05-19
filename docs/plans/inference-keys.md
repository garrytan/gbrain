# Plan: `inference_keys` — first-class upstream credentials

## Why

Today inference billing has two implicit problems:

1. **No authoritative classification.** The proxy decides at call time whether to use the customer's BYOK key or the platform key, but `inference_usage` doesn't record which decision was made. The current `Reports.by_harness/1` reconstructs the classification at read time by matching each call's `(harness, provider)` against the customer's currently-stored BYOK provider — which is wrong the moment a customer rotates or removes their key. The shipped LV docstring already calls this out.

2. **Mixed names.** `harnesses.inference_token_*` is not an inference key — it's the per-brain proxy-auth token (`gbi_h_…`) the agent sends to our proxy. Two different concepts ("the key the proxy uses to do inference" vs "the token a brain sends to the proxy") are sharing the word `inference` and one of them is misnamed.

## What we're building

Two clean primitives:

- **Inference keys** — actual upstream credentials. System (env-backed) and customer (BYOK, encrypted). Immutable rows; rotation creates a new row.
- **Proxy keys** — the per-brain `gbi_h_…` tokens that authenticate a brain to our proxy. Already exists, just misnamed today.

Every `inference_usage` row carries both FKs at write time. Reports query against them; no read-time reconstruction.

## Schema

```sql
CREATE TABLE inference_keys (
  id              BIGSERIAL PRIMARY KEY,
  provider        TEXT NOT NULL,        -- "anthropic" | "openai"
  key_source      TEXT NOT NULL,        -- "system" | "customer"
  encrypted_key   BYTEA,                -- NULL for system (env var); set for customer
  owner_user_id   BIGINT REFERENCES users(id) ON DELETE RESTRICT,  -- NULL for system
  key_hint        TEXT NOT NULL,        -- last 4 chars of the plaintext key
                                         -- (for system: snapshot at boot; changes on rotation)
  label           TEXT,                 -- e.g. "platform anthropic" / "brad's anthropic"
  inserted_at     TIMESTAMPTZ NOT NULL,
  deleted_at      TIMESTAMPTZ,          -- NULL = active; non-null = soft-deleted
                                         -- hard-delete is NEVER allowed: usage rows FK reference

  -- key_source / owner_user_id must agree
  CONSTRAINT key_source_owner_consistent
    CHECK ((key_source = 'system' AND owner_user_id IS NULL)
        OR (key_source = 'customer' AND owner_user_id IS NOT NULL)),

  -- An owner can have at most one ACTIVE customer key per provider at a time.
  -- System keys: exactly one ACTIVE row per (provider, "system") globally.
  CONSTRAINT one_active_per_owner_provider
    EXCLUDE USING btree (provider WITH =, COALESCE(owner_user_id, 0) WITH =)
    WHERE (deleted_at IS NULL)
);

ALTER TABLE inference_usage
  ADD COLUMN inference_key_id BIGINT REFERENCES inference_keys(id) ON DELETE RESTRICT,
  ADD COLUMN cost_cents       INTEGER,   -- COGS: what we paid upstream for this call
  ADD COLUMN price_cents      INTEGER;   -- ARR: what we'd charge a customer for this call
-- Backfill (below) populates these. After backfill: SET NOT NULL on all three.

-- Rename existing harnesses columns (active naming, not just an alias).
ALTER TABLE harnesses RENAME COLUMN inference_token_hash TO proxy_token_hash;
ALTER TABLE harnesses RENAME COLUMN inference_token_enc TO proxy_token_enc;
ALTER TABLE harnesses RENAME COLUMN previous_inference_token_hash TO previous_proxy_token_hash;
ALTER TABLE harnesses RENAME COLUMN previous_inference_token_expires_at TO previous_proxy_token_expires_at;
```

### Why both `cost_cents` and `price_cents` now (when we're not billing yet)

Stamping the cost AND the price at *write* time is the single highest-leverage future-proofing in this plan. Without it, every future billing capability requires either retroactively computing prices over historical rows (fragile, breaks when `Pricing` constants change in code) or backfilling a column we should have had from day one.

- `cost_cents` — what we paid the upstream provider for this call. Computed from `Pricing.cost_cents/1`. For BYOK rows this is `0` (we didn't pay; the customer paid their provider direct).
- `price_cents` — what we *would charge* a customer for this call. For now, identical to `cost_cents` for platform-paid calls (no margin applied yet). For BYOK rows it's `0` (we don't bill the customer per-token; their flat plan + their direct provider relationship is the billing model).

When we add margin: `price_cents` starts diverging from `cost_cents`. Plans gain a `markup_pct` (or per-model markup table). The proxy stamps `price_cents = cost_cents × markup` at write time. Historical rows keep whatever margin was in effect when they were written — no retroactive reprice.

**Daily aggregation is the billing grain.** Per-call rows in `inference_usage` are kept for audit + forensics, but billing reads `SUM(price_cents) GROUP BY (billing_account, date)`. We don't need a `inference_usage_daily` rollup table yet — the GROUP BY at query time is fine at current volume. Add it when (a) the daily aggregate query latency gets noticeable in production, or (b) we want to close + freeze a day's billing (snapshot the rollup, never recompute).

### Future billing extension (NOT in scope of this PR)

The schema above is deliberately billing-ready without committing to a billing model:

- Per-model pricing changes → add `inference_pricing` table with `(provider, model, cost_per_million, price_per_million, effective_from)`. Proxy reads the active row at call time, stamps the resulting `cost_cents` + `price_cents`. Until that table exists, `Pricing` constants in code remain the source.
- Settled billing periods → add `billing_periods` + `billing_line_items` snapshot tables. End-of-month cron snapshots `SUM(price_cents) BY (customer, date)` for the closed month and freezes it. Invoices read from the snapshot, never from `inference_usage` directly.
- Reconciliation → cron compares `SUM(cost_cents) WHERE key_source = 'system' AND inserted_at BETWEEN window` against the upstream provider's invoiced amount; >1% drift is paged.

All three layer cleanly on top of the columns this PR adds. None require schema changes to `inference_usage`.

After backfill, drop the obsolete columns on `customers`:

```sql
ALTER TABLE customers DROP COLUMN inference_provider;
ALTER TABLE customers DROP COLUMN inference_key_enc;
ALTER TABLE customers DROP COLUMN inference_key_hint;
ALTER TABLE customers DROP COLUMN inference_key_added_at;
```

(Drop in a second migration after the new code is live and stable.)

## Backfill

The migration backfills atomically:

1. Insert two `inference_keys` rows: `(provider="anthropic", key_source="system", key_hint="env")` and same for openai. `encrypted_key` and `owner_user_id` are NULL.

2. For every `customers` row with non-empty `inference_provider`: insert a customer `inference_keys` row carrying the encrypted key, hint, and `owner_user_id = customers.user_id`.

3. For every `inference_usage` row, stamp `inference_key_id`:
   - Find the harness's payor user.
   - If that user has an active customer key matching `usage.provider` → that key's id.
   - Otherwise → the system key's id for that provider.
   - This reproduces the proxy's current decision logic, deterministically, against `customers.inference_provider`.

4. `ALTER COLUMN inference_key_id SET NOT NULL` once every row is stamped.

The backfill is correct for the steady state (today). It does carry the same caveat as `Reports.by_harness/1` does *right now*: a customer who used to have a different provider gets reclassified by this backfill. Acceptable: nobody has rotated yet, and from this point forward stamps are authoritative.

## Proxy change

`GBrainWeb.Plugs.InferenceProxy.run/2` currently:

```elixir
case Inference.byok_key(consumer, provider) do
  {:ok, key} -> {:ok, key}
  :none -> platform_key_for(provider)
end
```

Becomes:

```elixir
case Inference.Keys.resolve(consumer, provider) do
  {:ok, %InferenceKey{key_source: "system"} = key} ->
    {:ok, system_secret_for(provider), key.id}
  {:ok, %InferenceKey{key_source: "customer", encrypted_key: enc} = key} ->
    {:ok, decrypt(enc), key.id}
  :no_provider_key ->
    {:error, :no_provider_key}
end
```

`record_call/2` already inserts the usage row; add `inference_key_id` to the attrs.

## Reports rework

`Reports.by_harness/1` becomes:

```elixir
def by_harness(since) do
  from(u in Usage,
    join: k in InferenceKey, on: k.id == u.inference_key_id,
    where: u.inserted_at >= ^since,
    where: u.status == @completed_status,
    where: u.consumer_type == "harness",
    group_by: [u.consumer_id, k.key_source],
    select: %{
      harness_id: u.consumer_id,
      key_source: k.key_source,
      cost_cents: ...computed from token sums...,
      calls: count(u.id)
    }
  )
  |> Repo.all()
  |> fold_by_harness()
end
```

No more read-time `byok_classification/1`. The read-time-caveat docstring vanishes.

`Reports.by_day/2` lands new — `[%{day, inference_key_id, calls, cost_cents}]` rows for the date range; chart helper zero-pads gaps.

`Reports.totals/1` becomes one SQL aggregate (no per-row Pricing call, since the per-row token sums already exist in `inference_usage`; Pricing is called at read time per (provider, model) combination).

## Wizard change

`HarnessSetupKeyLive`'s `save-inference-key` handler today calls `Customers.set_inference_key/4`. Change to:

```elixir
Inferences.Keys.set_byok(user, provider, raw_key)
```

`Inferences.Keys.set_byok/3`:

- Validates the key against the provider's `/v1/models` (unchanged from `Customers.validate_provider_key/2`, just relocated).
- Soft-deletes any existing active customer key for `(user, provider)`.
- Inserts a new active customer `inference_keys` row.
- Returns `{:ok, key}` or `{:error, reason}`.

The redirect-back-to-chat behavior is unchanged.

## Module shape

```
GBrain.Inference
├── Keys                  -- inference_keys CRUD + lookup
│   ├── set_byok/3
│   ├── resolve/2          -- (harness, provider) -> {:ok, key} | :no_provider_key
│   ├── list_active/1      -- list all active keys (admin view)
│   └── soft_delete/1
├── ProxyTokens           -- the per-brain gbi_h_ token (rename of current Inference functions)
│   ├── mint/1
│   ├── ensure/1
│   ├── rotate/1
│   ├── revoke/1
│   └── find_consumer/1
├── Reports               -- (existing)
└── Usage                 -- (existing schema, +inference_key_id FK)
```

The top-level `GBrain.Inference` module shrinks to `consumer()` type + a few thin delegates.

## Tests

- `test/gbrain/inference/keys_test.exs`
  - `resolve/2` returns customer key when present, system when not, `:no_provider_key` when system isn't configured either
  - `set_byok/3` soft-deletes prior active key for the same `(user, provider)`
  - `EXCLUDE` constraint prevents two active customer keys per `(user, provider)` at the DB level
- `test/gbrain/inference/reports_test.exs`
  - `by_harness/1`: a brain with calls against both system and customer keys returns both rows with correct attribution
  - `by_day/2`: zero-pads empty days in the date range
- `test/gbrain_web/plugs/inference_proxy_test.exs`
  - Existing test extended: usage row inserted gets the correct `inference_key_id` stamped
- `test/gbrain_web/live/ministry/inference_live_test.exs`
  - The platform / BYOK split values on the ministry page match what `Reports.by_harness/1` returns (no test today; add)

## What this is NOT doing

- No `brain_inferences` attachment table. The `inference_usage` rows ARE the attachment history; "which key did this brain use when" is queryable from there.
- No customer-facing "switch BYOK on/off" UI. Operation exists in `Keys.soft_delete/1` but no button calls it. Future work.
- No daily rollup table. Querying `inference_usage` directly is fine at current volumes; revisit if a daily aggregate query gets slow.
- No `provider` switching for a customer. The wizard still locks one provider per customer. If a customer wanted Anthropic AND OpenAI BYOK, that's two active customer keys (one per provider) — the schema supports it, the wizard doesn't expose it yet.
- No change to the agent-side wire shape. Agents still send `x-api-key: gbi_h_…` to our proxy. The token is just internally renamed to `proxy_token` instead of `inference_token` for clarity.

## Order of operations

**Single PR. Two sequential migrations + the code change, all in the same branch.** The migrations are split to avoid a crash window during Fly's rolling deploy where one machine runs old code (reads `customers.inference_*`) while another runs new code (reads `inference_keys`). Migration 1 keeps both code paths alive simultaneously; Migration 2 drops the old paths only after all machines are on new code.

### Migration 1 (expand)

Runs at the same deploy that ships the new code. After it runs, **both old and new code paths work**:

1. `CREATE TABLE inference_keys` with constraints.
2. `ALTER TABLE inference_usage ADD COLUMN inference_key_id, cost_cents, price_cents` (nullable).
3. Insert system inference_keys rows (one per provider).
4. Copy each `customers.inference_*` non-null row into a new `inference_keys` row (`key_source = 'customer'`, owner_user_id set).
5. Backfill `inference_usage.inference_key_id` for every existing row (match `consumer_id → harness → org → payor_user`, look up active customer key for the row's provider, fall back to system row).
6. Backfill `cost_cents` and `price_cents` from `Pricing.cost_cents/1` for every existing row. For BYOK rows, both are 0.
7. `ALTER COLUMN inference_key_id SET NOT NULL`; same for `cost_cents`, `price_cents`.

Note: this migration does NOT drop `customers.inference_*` and does NOT rename `harnesses.inference_token_*`. The old code (rolling out) keeps reading from those columns while new code reads from `inference_keys`. Both paths return the same answer (the backfill ensures it).

### Code deploys

Proxy, Reports, wizard, ministry LV all update to read from `inference_keys`. Module split. Old code on draining machines keeps using `customers.inference_*` until it's replaced; new code never touches those columns.

Verify on staging: chat works for BYOK + platform brains; /ministry/inference shows split totals; no errors during the rolling deploy.

### Migration 2 (contract)

Runs same day or next day, once staging is confirmed healthy. By this point all machines are on new code that no longer references `customers.inference_*` or `harnesses.inference_token_*`. Zero crash window.

8. `DROP COLUMN customers.inference_provider, inference_key_enc, inference_key_hint, inference_key_added_at`.
9. `RENAME COLUMN harnesses.inference_token_hash TO proxy_token_hash` (and the `_enc`, `previous_inference_token_hash`, `previous_inference_token_expires_at` siblings).
10. Tiny code follow-up: update `Harness` schema's `field :inference_token_*` declarations to `field :proxy_token_*`.

Both migrations and the code change live in this one PR — committed in sequence, deployed via `./gb staging fly deploy` (which runs migrations as part of the release). The split exists for runtime safety during deploy, not for review structure.

Followups (their own future PRs, opt-in):
- Customer-facing usage surface at `/workspace/harnesses/:id/usage` — token-burn-as-product-metric. Data is ready in PR 1; this is a render layer.
- Customer self-serve "switch BYOK off" via the account page.
- Per-provider customer keys exposed in the wizard.
- Operator override (force a specific key onto a brain).
- Daily rollup table if `Reports.by_day/*` query latency becomes a problem.
- Pricing versioning table when prices change in the wild.
- Settled billing periods + reconciliation when we start billing.

## Open questions

- **Backfill ordering with active traffic.** During the migration window, the proxy is still inserting new `inference_usage` rows. The migration needs to either (a) take a brief lock, do all rows in one transaction, or (b) be done in two deploys: first add the column nullable + start populating, then a follow-up backfills historical and sets NOT NULL. (b) is safer at any real scale; for current volume (a) is fine.
- **Encrypted key column on `inference_keys` vs reading from `customers.inference_key_enc` until cutover.** Cleanest: copy at migration time, then drop the customers column in PR 2. Risk window: if the new code reads `inference_keys.encrypted_key` and that's stale relative to a key the user just rotated through the old wizard path, we'd use the stale key. Mitigation: the wizard rewrite goes in the same PR as the column add, so there's no stale path.
