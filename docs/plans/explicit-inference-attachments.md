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

## Follow-ups (queued, not blocking the deploy)

Tracked here because the session task list that surfaced them isn't
durable. Cross-link from `docs/authorization-policies.md` for the
two that are already half-documented there.

### 1. BYOK platform-debit fail-loud sentinel

**Why:** the proxy gate (PR #73, now subsumed into the custodian
model) prevents future leaks at one layer. Defense in depth: if
another code path ever debits the platform allowance against a BYOK
harness, we want to know in 60 seconds — not two months. The
2026-Q2 leak ran undiscovered because nothing alarmed.

**Shape:** a `:logger` handler, sibling to
`GBrain.Secrets.LoggerAlarm`. Scans every `Credits.record_inference/3`
write. If `paid_from == "platform"` AND the harness's current plan
declares `inference.customer_key: true`, fire a `Logger.error` with
structured metadata. The handler posts a fatal Sentry event with a
throttle (one per minute per harness via ETS, same pattern as
`LoggerAlarm`).

**Files (sketch):**
- New: `lib/gbrain/inference/byok_debit_alarm.ex`
- Attach in `lib/gbrain/application.ex` next to `LoggerAlarm.attach()`
- Test: `test/security/byok_debit_alarm_test.exs` — synthetic
  platform debit on a BYOK harness via direct
  `Credits.record_inference/3` call (bypassing the proxy gate),
  assert a `Logger.error` of the right shape fires.

### 2. Trial-expiry proxy gate

**Why:** `Entitlement.trial_ends_at` is the cleanup signal for comp
brains, but nothing today refuses inference once the trial expires.
The `Workers.DeleteHarness` worker eventually GCs the machine, but
in the window between "trial expired" and "machine destroyed,"
inference is still served.

**Shape:** extend `authorize_attachment/2` (or sit beside it):

    defp authorize_trial_active({:harness, id} = consumer, _attachment) do
      case Repo.get_by(Entitlement, harness_id: id) do
        %Entitlement{trial_ends_at: %DateTime{} = ends_at} ->
          if DateTime.compare(ends_at, DateTime.utc_now()) == :lt do
            {:trial_expired, consumer}
          else
            :ok
          end
        _ -> :ok
      end
    end

**Test:** add a row in `test/security/inference_proxy_threat_test.exs`
under "attachment-based authorization." Trial brain with
`trial_ends_at` in the past → 402 `trial_expired`. Future or nil
`trial_ends_at` → not refused.

**Doc:** flip the row in `docs/authorization-policies.md` from
"Not yet enforced" to a real enforcement reference.

### 3. Comp-ceiling refusal

**Why:** comp brains have `stripe.price_cents == 0` and depend on a
manual `mint_period` to seed their `AllowancePeriod`. If the mint
step is missed, the proxy currently falls through to platform debit
with no cap.

**Shape (two options, pick one):**
- a. Proxy refuses platform debit when the consumer's plan is a comp
  tier AND no current `AllowancePeriod` exists. Operator has to
  mint a period before inference can flow.
- b. Provision-time eager mint: when a comp entitlement lands,
  `Credits.mint_period/2` runs immediately rather than waiting for
  the webhook. Simpler, but couples provisioning to billing logic.

Option (a) is the defensive choice (matches "refuse rather than
silently mis-bill"). Option (b) is the ergonomic one.

**Test:** new threat test — comp brain with no `AllowancePeriod` →
402; comp brain with a fresh period → not refused.

### 4. CI test job swallows test failures via `| tee`

**Why:** the workflow runs
`mix coveralls.json --slowest 10 2>&1 | tee test-output.log`.
The pipe's exit code is the LAST command (`tee`), which returns 0
regardless. Test failures don't fail the job. PR #76's broken
`Backfill.plan_for/1` test slipped through because of this. PR #78
fixed the test; the pipeline is still broken.

**Shape:** swap the pipe for `set -o pipefail` (bash builtin), or
capture the exit code explicitly:

    set -o pipefail
    mix coveralls.json --slowest 10 2>&1 | tee test-output.log

or

    mix coveralls.json --slowest 10 2>&1 | tee test-output.log
    exit ${PIPESTATUS[0]}

**Files:** `.github/workflows/ci.yml`, the `test` job step.

**Verification:** introduce a failing test in a branch, push, verify
the test job goes red. Revert.

### 5. BYOK no-key wizard / unattached-brain UX

**Why:** flagged during the staging demo walkthrough. Two rough
edges:

- The `/setup-key` wizard is functional but ugly — same as it was
  before this work. No layout polish, no error-recovery flow if the
  customer's key is rejected by the provider.
- The "unattached non-BYOK brain" state (Explorer with no
  attachment, theoretically post-failed-backfill) has no
  customer-facing recovery path. Chat surfaces a generic error;
  there's nowhere for the user to go.

**Shape:** scope as a separate `docs/plans/setup-key-polish.md`
when someone gets to it. Not blocked by anything in this plan, and
the safety property holds either way (proxy refuses; nothing leaks).
