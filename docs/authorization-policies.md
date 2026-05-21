# Authorization policies

Registry of plan / entitlement attributes that imply an authorization
or billing decision, where each is enforced, and the test that pins
it.

The rule: **every attribute that implies a billing/access decision
must have a real enforcement gate at the security boundary.** Without
that, the attribute is convention, not policy — and convention
silently fails when a new code path bypasses it (the BYOK platform-debit
leak of 2026-Q2 was exactly that shape).

## Registry

| Attribute | Meaning | Enforcement | Test |
|---|---|---|---|
| `inference.customer_key: true` (BYOK plan) | Customer must supply their own provider key | `attach_for_plan/2` inserts no attachment when org has no customer key; proxy refuses with 402 `byok_missing_customer_key` (`lib/gbrain_web/plugs/inference_proxy.ex:authorize_attachment/2`). `/setup-key` wizard inserts the attachment when the customer pastes a key. | `test/security/inference_proxy_threat_test.exs` "attachment-based authorization"; `test/gbrain/inference/anthropic/keys_test.exs` "attach_for_plan/2" |
| `Key.platform?(key)` / `Key.customer?(key)` | Discriminates the key row used for routing | Proxy reads attachment.key and branches via `customer_key_from/1` (treats platform as nil → forward_and_record uses env bytes; customer → use the decrypted key) | `test/gbrain/inference/anthropic/keys_test.exs` "resolve_attachment/1" + "attach_for_plan/2" |
| `inference.allowance_cents` | Per-period spend cap | `Inference.Allowance.AllowancePeriod` enforces during `check_cap`/`pre_flight_balance` in the proxy | `test/gbrain_web/plugs/inference_proxy_test.exs` "pre-flight credit gate" + "shutoff bailout" |
| `Entitlement.inference_shutoff_at` (ops-set) | Hard pause inference for this brain | `Inference.shutoff?/1` checked first thing in `check_cap` | `test/gbrain_web/plugs/inference_proxy_test.exs` "shutoff bailout" |
| `Entitlement.trial_ends_at` (comp / trial) | Trial expires; brain should stop accepting inference | **Not yet enforced.** Tracked as [#84](https://github.com/overtonxyz/gbrain/issues/84). Should join `authorize_attachment/2` or sit beside it. | TBD (filed in #84) |
| `plan.stripe.price_cents == 0` (comp tier) | No subscription; allowance comes from manual mint | Provisioner stamps `allowance_cents`; proxy refuses without a current `AllowancePeriod`. If period-mint webhook is missing, brain falls through to platform debit with no cap. Tracked as [#85](https://github.com/overtonxyz/gbrain/issues/85). | TBD (filed in #85) |

## When you add a new plan attribute

Before merging the plan-file change:

1. Add the field to `priv/plans/<id>/plan.md` frontmatter (and the
   plan-loader spec in `lib/gbrain/plans.ex`).
2. Decide if the field implies an authorization or billing decision.
   If not, you're done. If yes, continue.
3. Implement the enforcement gate:
   - **Inference routing** (which key, refuse vs. forward): a branch
     in `Inference.Keys.attach_for_plan/2` at provision time, OR a
     step in the proxy's `with` chain alongside `authorize_attachment/2`.
   - **Spend caps**: extend `Credits` / `AllowancePeriod`.
   - **Lifecycle gates** (provisioning, destruction): a branch in
     `Harnesses.create/3` or the relevant Oban worker.
4. Add a pinned regression test in `test/security/*` or the relevant
   `*_test.exs`. The test should reference this doc.
5. Add the row to the table above.

## Architecture: attachment-as-data, plan-blind proxy

Per `docs/plans/explicit-inference-attachments.md`. The inference
proxy used to ask "is a customer key resolved?" — absence meant "fall
back to platform." That single boolean had to encode three states
(customer-pays, platform-pays, refuse), and the encoding was wrong by
default.

The current model: every harness has a per-provider attachment row
pointing at a real key (custodian held by an org for customer keys,
held by gbrain for the platform row). The proxy is a dumb resolver —
row exists → use it; no row → refuse. Plan attributes affect what the
*provisioner* inserts; they don't affect what the *proxy* reads.

If you find yourself adding `case Plans.get(...) do` in the proxy hot
path, push that decision back to provisioning instead. The proxy
stays a flat resolver; the data carries the policy.

## Related

- `docs/plans/explicit-inference-attachments.md` — the refactor that
  made attachment-as-data the model
- `docs/secrets.md` — the related five-layer defense for keeping real
  provider keys out of tenant containers (separate concern)
- `docs/harness-failure-modes.md` — when a new authz gap surfaces in
  production, file a row there too
