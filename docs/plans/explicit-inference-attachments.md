# Plan: explicit inference attachments (custodian model)

Status: drafted 2026-05-20.

## What this changes

Before: a harness's inference routing was *inferred* at request time
("look up a customer key; if found, customer pays; if not, fall back
to the platform key"). Absence-means-platform produced two real leaks:

1. **BYOK + no customer key → platform.** Customers were billed against
   the platform Anthropic / OpenAI bill for ~2 months in early 2026.
2. **Org has customer key + Explorer brain → customer's provider.**
   Auto-attach fanned out indiscriminately, silently billing the
   customer for platform-billed brains.

After: every brain has an explicit per-provider attachment row
pointing at a real key. The key carries a `custodian_org_id`:

- `NULL` → platform key (gbrain holds custody; bytes live in env)
- set    → customer key (org holds custody; bytes Cloak-encrypted)

The proxy reads the attachment, branches on `Key.platform?/1`, and
refuses (402) when no row exists.

## Why custodian instead of a `kind` column

Earlier draft used a `kind: :customer | :platform` enum on the
attachment table with a nullable FK. That worked but had two
asymmetries: customer rows had a key_id, platform rows didn't; and
"who pays" was duplicated between the attachment table and the keys
table's owner_org_id.

Custodian unifies them. The same field already half-existed
(`owner_org_id`). Renaming it to `custodian_org_id` makes the semantic
honest ("Anthropic owns the credential; the org has custody"), and
making it nullable lets it carry the platform-vs-customer
discrimination at the source. The attachment table goes back to being
a pure junction with NOT NULL FKs.

## Design

### Schema

```
anthropic_keys
──────────────
id: 1, custodian_org_id: NULL, encrypted_key: NULL    ← platform row
id: 7, custodian_org_id: 12,   encrypted_key: <enc>   ← customer key

harness_anthropic_keys (pure junction)
──────────────────────
harness_id: 42, anthropic_key_id: 1                   ← Explorer → platform
harness_id: 43, anthropic_key_id: 7                   ← BYOK → customer key
harness_id: 44 (no row)                               ← unattached, refuse
```

Migration changes:
- Rename `owner_org_id` → `custodian_org_id` on `anthropic_keys` + `openai_keys`.
- Make `custodian_org_id`, `encrypted_key`, `key_hash`, `key_hint` nullable.
- Replace the `(owner_org_id, key_hash)` unique constraint with a
  partial unique index scoped to `custodian_org_id IS NOT NULL`.
- Add a partial unique index enforcing at most one platform row per
  provider.
- Seed one platform row per provider as a data step.

### Discrimination

Per-provider Key schemas expose three helpers:

```elixir
Key.platform?(key)  # custodian_org_id IS nil
Key.customer?(key)  # custodian_org_id IS set
Key.type(key)       # :platform | :customer  (case statements)
Key.platform()      # the seeded platform row
```

### Provisioner

`Harnesses.record_entitlement/3` calls `Inference.Keys.attach_for_plan/2`
after the entitlement is stamped. Per provider:

- BYOK plan + org has customer key → `:customer` attachment (the key row).
- BYOK plan + no customer key → no attachment (wizard inserts later).
- Platform plan → `:platform` attachment (the seeded platform row).

Idempotent — only inserts when no row exists for (harness, provider).

`set_customer_key` fans out the new customer key only to BYOK
harnesses in the org. Explorer brains keep their platform attachment.

### Proxy

The `with` chain becomes:

```elixir
attachment = Inference.Keys.resolve_attachment(harness, provider),
:ok <- authorize_attachment(consumer, attachment),
customer_key = customer_key_from(attachment),
:ok <- check_cap(...),
...
```

`authorize_attachment/2`:
- Attachment present → :ok (the key row decides what bytes upstream gets).
- No attachment + BYOK plan → 402 `byok_missing_customer_key`.
- No attachment + any other plan → 402 `inference_unattached`.

`customer_key_from/1` extracts the key when it's a customer row, nil
for platform — preserving the downstream code's "nil = platform paid"
contract.

### Backfill

`mix gbrain.attachments.backfill [--apply]`. Walks every harness:

- Already has attachment for both providers → skip.
- Otherwise calls `attach_for_plan` (idempotent on (harness, provider)).

Must run on every target between PR-merge and proxy-cutover; otherwise
existing brains receive 402 inference_unattached.

## Phases

Built as one branch (`inference-custodian-keys`) with atomic commits:

1. Migration + Key schema (custodian rename + nullable + platform helpers + seed)
2. Keys context (attach_for_plan, fanout BYOK-only, list filters)
3. Harnesses.record_entitlement wiring
4. Proxy rewrite (resolve_attachment, authorize_attachment)
5. Backfill task + test
6. Ministry inference column
7. docs/authorization-policies.md + memory entry

## Deploy order (load-bearing)

For each target (lol, then io):

1. Deploy code → migration runs → platform rows seeded.
2. Run `./gb <target> ssh console -C "mix gbrain.attachments.backfill --apply"`
   — every existing harness gets an attachment. (Pre-deploy state: no
   attachments yet. Post-deploy: migration ran but new code refuses
   unattached. The backfill closes the window.)
3. Spot-check `/ministry/harnesses` shows the right per-harness
   attachment.
4. Smoke-test a BYOK + an Explorer brain.

`feedback_never_deploy_prod_unprompted.md` applies — production deploy
needs explicit per-deploy go.

## What this deliberately does NOT do

- Doesn't put the real platform `sk-ant-…` bytes in the DB. The
  platform row has `encrypted_key: NULL`; the bytes still live in env.
- Doesn't introduce multi-customer-key-per-org. Still one active
  customer key per org per provider.
- Doesn't gate by model. The attachment says "this brain routes
  through this key"; model selection is a separate layer.
- Doesn't address trial-expiry / comp-ceiling gates (see follow-ups).
