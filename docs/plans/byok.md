# Plan: BYOK — Bring Your Own Inference Key

**Status:** scoped 2026-05-16. Build on staging, ship to production once a real fresh-signup smoke completes against a real provider key.

The first paid offering where the customer pays their AI provider direct instead of through us. We host the brain; they bring the key. New $150/mo plan tier alongside Explorer (Researcher/Savant tiers were dropped before launch).

## What changes for the customer

1. Plan picker shows a fourth tier: **Bring Your Own Key — $150/mo.** Pitch: "We host the brain. You pay your AI provider direct."
2. Stripe Checkout completes as normal. Their harness provisions as normal.
3. A new account-level page at `/workspace/api-keys` lets them paste either an Anthropic key or an OpenAI key.
4. Until a key is on file, the workspace shows a persistent banner: "Add your inference key to start chatting." The brain is up and reachable, but chat attempts return the proxy's existing `:no_provider_key` error.
5. Once they paste, validate-on-save, save. From then on every chat call is forwarded to their provider using their key.

A customer with two BYOK brains pastes the key once. Per-user, not per-harness — keys are personal credentials, not brain attributes.

## What changes for engineering

**One function, one migration, one settings page, one banner, one plan file.** The reason it's that small is that the inference proxy is already multi-provider and already substitutes the platform key per request. The proxy has all the routing, auth header substitution (Anthropic `x-api-key`, OpenAI `Authorization: Bearer`), streaming parsers, and usage extraction. The substitution itself happens in exactly one function — `real_key_for/1` at `lib/gbrain_web/plugs/inference_proxy.ex:420` — and that's where BYOK plugs in.

### Inference path

Today:

```elixir
defp real_key_for(:anthropic), do: fetch_key(:anthropic_api_key)
defp real_key_for(:openai),    do: fetch_key(:openai_api_key)
```

After:

```elixir
defp real_key_for(provider, %{customer: customer}) do
  case Customers.inference_key(customer, provider) do
    {:ok, key} -> key                                # customer brought their own
    :none      -> fetch_key(platform_key(provider))  # current behavior
  end
end
```

That's it. Token validation, header stripping, streaming usage capture, metering all stay identical. Metering does need one branch: if the key is the customer's, don't accumulate spend toward our platform shutoff threshold (they're paying their provider direct).

### Data model

One reversible migration on `customers`:

```elixir
def change do
  alter table(:customers) do
    add :inference_provider,    :string                    # "anthropic" | "openai" | nil
    add :inference_key_enc,     :binary                    # Cloak AES-GCM
    add :inference_key_hint,    :string                    # last 4 chars, plain
    add :inference_key_added_at, :utc_datetime_usec
  end
end
```

`Customers.inference_key(customer, provider)` returns `{:ok, decrypted_key} | :none`. `Customers.set_inference_key(customer, provider, raw_key)` validates against the provider's `models` endpoint, encrypts, persists, stamps the hint.

Naming intentionally avoids the word "byok" in the schema — that's the marketing surface, not a data-model concept. The column describes what it is: a customer-provided inference-provider credential.

### Plan catalog

`priv/plans/byok-150/plan.md`:

```yaml
---
name: Bring Your Own Key
description: We host the brain. You pay your AI provider direct.
stripe:
  lookup_key: plan_byok_15000
  price_cents: 15000
docker:
  image: registry.fly.io/gbrain-runtime-openclaw:latest
fly:
  size: shared-cpu-2x
  memory_mb: 4096
  volume_gb: 10
inference:
  byok: true
---
```

Same compute as Explorer; differentiator is the price and the `inference.byok` flag. The flag exists so the banner-vs-no-banner UI decision is a plan property, not a per-customer flag.

### Plan dispatch precondition

`lib/gbrain/harnesses.ex:1077` is currently:

```elixir
defp plan_for(%Harness{}) do
  case GBrain.Plans.get("explorer") do
    nil -> raise "..."
    plan -> plan
  end
end
```

That hardcoding means any plan selected at checkout still provisions as Explorer. Has to be fixed regardless of BYOK — the BYOK build just makes it impossible to avoid. The fix is one line: look up `entitlement.plan_id` and resolve via `Plans.get/1`. Migration to add `plan_id` on `harness_entitlements` if it isn't there yet.

### Surfaces

| Surface | What it does |
|---|---|
| `/workspace/api-keys` | Paste / replace key. Provider dropdown (Anthropic, OpenAI). Last-4 hint only for the current key. |
| Workspace dashboard banner | Shown only when the user has at least one BYOK brain and no inference key on file. One-click to `/workspace/api-keys`. |
| Plan picker | The fourth tier card. No special copy beyond the pitch line. |

URLs say "api-keys" because that's what users google for. The DB column says "inference_*" because that's what the engineering vocabulary calls it.

### Failure modes

- **Customer's key invalid at save time.** Validation hits `api.anthropic.com/v1/models` or `api.openai.com/v1/models` once; bad key → save rejected with the provider's error message. Cheap, no harness side effect.
- **Customer's key revoked later.** Proxy returns the upstream 401 verbatim. UI shows the banner re-armed.
- **Customer's key rate-limited.** Proxy returns 429 verbatim. No retry on our side.
- **Customer cancels their Stripe subscription.** Existing gap — no webhook handler. Their brain keeps working until manual reconcile. Not BYOK-specific but BYOK is the first product where this matters monthly.
- **Customer's key never reaches a tenant container.** The encrypted key lives on the mothership only; the proxy is mothership-side. The five-layer secrets defense in `docs/secrets.md` stays intact. The `GBrain.Secrets.@patterns` already recognize `sk-ant-*` and `sk-proj-*` shapes for the leak alarm.

## What's in v1

1. Migration adding `inference_provider`, `inference_key_enc`, `inference_key_hint`, `inference_key_added_at` on `customers`.
2. Migration adding `plan_id` on `harness_entitlements` if missing.
3. `priv/plans/byok-150/plan.md` + `inference.byok` flag plumbed through `GBrain.Plans`.
4. `Harnesses.plan_for/1` reads `entitlement.plan_id` instead of hardcoding.
5. `Customers.inference_key/2` + `Customers.set_inference_key/3` context functions.
6. Inference proxy `real_key_for/2` change to consult the customer.
7. Metering branch to skip platform spend tracking when BYOK is in play.
8. `/workspace/api-keys` LiveView (paste, validate, persist, last-4 hint).
9. Workspace dashboard banner when BYOK brain exists and no key.
10. Tests: proxy fork unit tests, validation-on-save controller test, real-key smoke against a staging tenant.
11. Doc updates: `docs/secrets.md` adds the new credential to the leak inventory; `docs/plans/byok.md` (this file) gets a status update once shipped.

## What's NOT in v1

- Per-harness keys. One key per user across all their BYOK brains.
- Multiple keys per provider per user (the OpenAI dashboard supports project-scoped keys; we don't replicate that — one key per provider per user).
- Spend caps or budget alerts on the customer's bill. They watch their provider dashboard.
- Stripe webhook handler for sub cancellation. Bundle separately; it's a global gap, not a BYOK feature.
- A "downgrade to read-only when key is invalid" brain state. The proxy's 401 surface is enough for v1.

## Build order

1. Migration + Customers context functions + tests.
2. Plan catalog entry + plan_for fix + tests.
3. Proxy `real_key_for/2` change + metering skip + tests.
4. `/workspace/api-keys` LiveView + dashboard banner.
5. End-to-end smoke on staging with a real test provider key against a comp-provisioned brain (`mix gbrain.harness.provision`).
6. Promote to production after staging is solid for a session or two.

## Open questions

- **Stripe webhook scoping.** Worth bundling sub-cancellation handling into this milestone? Not strictly required, but BYOK is the first product where a Stripe cancel mid-month is something we should notice fast.
- **Key validation cadence.** Validate only on save, or re-validate on a schedule? Save-only is simpler and the proxy will catch the next "key broke later" case anyway. Defaulting to save-only unless someone says otherwise.
- **Multi-key per provider per user.** OpenAI users sometimes hold multiple project-scoped keys; do we want a UI for picking which one a given brain uses? Defer until someone asks.
