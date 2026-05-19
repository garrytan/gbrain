defmodule GBrain.Credits do
  @moduledoc """
  Credit accounting for inference. Two buckets, two behaviors:

  - **Allowance** (per brain, per cycle) lives on `allowance_periods`.
    Snaps to `allowance_cents` at period mint. Resets each cycle by
    minting a new row.
  - **Customer credits** (per org, rolls over) live on
    `orgs.customer_credits_cents` as a running cache, with
    `credit_transactions` as the deposit/refund audit ledger.

  `debit/3` is the hot-path function — drains allowance first, falls
  through to customer credits, returns `:insufficient_credit` if both
  are empty. Both writes are atomic single-statement SQL UPDATEs guarded
  by a WHERE clause that prevents the bucket from going negative, so
  there's no read-modify-write race.

  This module owns the running counters. The granular per-call ledger
  is `inference_usage` (already exists, with `cost_cents`,
  `allowance_period_id`, `paid_from` added in Phase 2). The per-day
  rollup is `inference_daily` (atomic UPSERT alongside debit).

  Higher-level orchestration (Ecto.Multi that combines this with
  inference_usage INSERT + inference_daily UPSERT) lands in Phase 2.

  See `docs/plans/stripe-metering.md`.
  """

  alias GBrain.Credits.{AllowancePeriod, CreditTransaction}
  alias GBrain.Harnesses.{Entitlement, Harness}
  alias GBrain.Inference.Usage
  alias GBrain.Orgs.Org
  alias GBrain.Repo

  import Ecto.Query

  @type debit_result ::
          {:ok, :allowance}
          | {:ok, {:customer_credits, integer()}}
          | {:error, :insufficient_credit}

  @doc """
  Debit `cost_cents` against the period's allowance first, falling
  through to the org's customer credits if the allowance can't cover
  it. Returns the bucket that paid (and the new customer-credits
  balance on fallback), or `:insufficient_credit` when neither has
  enough.

  Atomic — safe under concurrent calls. Either bucket can drain to
  zero exactly, never negative.

  Caller is responsible for wrapping in an Ecto.Multi alongside the
  inference_usage INSERT + inference_daily UPSERT in Phase 2.
  """
  @spec debit(AllowancePeriod.t() | nil, integer(), pos_integer()) :: debit_result()
  def debit(period, org_id, cost_cents) when is_integer(cost_cents) and cost_cents > 0 do
    case try_debit_allowance(period, cost_cents) do
      :ok ->
        {:ok, :allowance}

      :insufficient ->
        case try_debit_customer_credits(org_id, cost_cents) do
          {:ok, new_balance} -> {:ok, {:customer_credits, new_balance}}
          :insufficient -> {:error, :insufficient_credit}
        end
    end
  end

  # No active period → straight to customer credits (covers brand-new
  # entitlements where the first period hasn't minted yet, and dunning
  # states where the prior period is closed).
  defp try_debit_allowance(nil, _cost), do: :insufficient

  defp try_debit_allowance(%AllowancePeriod{id: period_id}, cost_cents) do
    now = DateTime.utc_now()

    {:ok, %{num_rows: n}} =
      Repo.query(
        """
        UPDATE allowance_periods
           SET consumed_cents = consumed_cents + $1, updated_at = $2
         WHERE id = $3 AND consumed_cents + $1 <= allowance_cents
        RETURNING id
        """,
        [cost_cents, now, period_id]
      )

    if n == 1, do: :ok, else: :insufficient
  end

  defp try_debit_customer_credits(org_id, cost_cents) do
    now = DateTime.utc_now()

    {:ok, %{num_rows: n, rows: rows}} =
      Repo.query(
        """
        UPDATE orgs
           SET customer_credits_cents = customer_credits_cents - $1, updated_at = $2
         WHERE id = $3 AND customer_credits_cents >= $1
        RETURNING customer_credits_cents
        """,
        [cost_cents, now, org_id]
      )

    case {n, rows} do
      {1, [[new_balance]]} -> {:ok, new_balance}
      {0, _} -> :insufficient
    end
  end

  @doc """
  Find the active `allowance_periods` row for the harness's
  entitlement — the one whose `[period_start_at, period_end_at)` window
  contains `now`. Returns `nil` when no period is active (rollover gap
  / dunning / brand-new entitlement awaiting first invoice.paid).

  Resolves the entitlement off the harness's preloaded association or
  via a lookup if needed.
  """
  @spec current_period_for(Harness.t() | integer()) :: AllowancePeriod.t() | nil
  def current_period_for(%Harness{} = harness) do
    case entitlement_id_for(harness) do
      nil -> nil
      ent_id -> current_period_for_entitlement(ent_id)
    end
  end

  def current_period_for_entitlement(entitlement_id) when is_integer(entitlement_id) do
    now = DateTime.utc_now()

    from(p in AllowancePeriod,
      where:
        p.entitlement_id == ^entitlement_id and
          p.period_start_at <= ^now and
          p.period_end_at > ^now,
      order_by: [desc: p.period_start_at],
      limit: 1
    )
    |> Repo.one()
  end

  defp entitlement_id_for(%Harness{id: harness_id}) do
    from(e in Entitlement, where: e.harness_id == ^harness_id, select: e.id)
    |> Repo.one()
  end

  @doc """
  Mint a new allowance period for an entitlement. Used by the
  `invoice.upcoming` / `invoice.paid` webhook handlers (Phase 3) and
  by tests. `allowance_cents` is snapshotted at insert time — the
  caller passes the value to freeze.
  """
  @spec mint_period(Entitlement.t() | integer(), %{
          period_start_at: DateTime.t(),
          period_end_at: DateTime.t(),
          allowance_cents: non_neg_integer(),
          stripe_invoice_id: String.t() | nil
        }) :: {:ok, AllowancePeriod.t()} | {:error, Ecto.Changeset.t()}
  def mint_period(%Entitlement{id: ent_id}, attrs), do: mint_period(ent_id, attrs)

  def mint_period(entitlement_id, attrs) when is_integer(entitlement_id) do
    %AllowancePeriod{}
    |> AllowancePeriod.changeset(Map.put(attrs, :entitlement_id, entitlement_id))
    |> Repo.insert()
  end

  @doc """
  Add `amount_cents` to the org's customer-credit balance and write the
  ledger row in one transaction. The idempotency_key dedupes against
  Stripe webhook retries and against concurrent recharge attempts.

  Returns `{:ok, %{transaction, balance}}` on first write,
  `{:ok, :duplicate}` if the idempotency_key already exists.
  """
  @spec add_customer_credits(integer(), %{
          kind: String.t(),
          amount_cents: integer(),
          source: String.t(),
          idempotency_key: String.t(),
          stripe_payment_intent_id: String.t() | nil,
          stripe_charge_id: String.t() | nil,
          metadata: map()
        }) ::
          {:ok, %{transaction: CreditTransaction.t(), balance_cents: integer()}}
          | {:ok, :duplicate}
          | {:error, Ecto.Changeset.t()}
  def add_customer_credits(org_id, %{amount_cents: amount} = attrs) when is_integer(amount) do
    attrs = Map.merge(%{metadata: %{}}, attrs) |> Map.put(:org_id, org_id)

    Ecto.Multi.new()
    |> Ecto.Multi.insert(:transaction, CreditTransaction.changeset(%CreditTransaction{}, attrs))
    |> Ecto.Multi.run(:balance, fn _repo, _ ->
      now = DateTime.utc_now()

      {:ok, %{num_rows: 1, rows: [[new_balance]]}} =
        Repo.query(
          """
          UPDATE orgs
             SET customer_credits_cents = customer_credits_cents + $1, updated_at = $2
           WHERE id = $3
          RETURNING customer_credits_cents
          """,
          [amount, now, org_id]
        )

      {:ok, new_balance}
    end)
    |> Repo.transaction()
    |> case do
      {:ok, %{transaction: tx, balance: balance}} ->
        {:ok, %{transaction: tx, balance_cents: balance}}

      {:error, :transaction, %Ecto.Changeset{errors: [idempotency_key: _]}, _} ->
        {:ok, :duplicate}

      {:error, _, %Ecto.Changeset{} = changeset, _} ->
        {:error, changeset}
    end
  end

  @doc """
  Record an inference call across all three tables in one transaction.

  - INSERT `inference_usage` row (with `cost_cents`, `paid_from`,
    `allowance_period_id` stamped based on which bucket pays).
  - UPSERT `inference_daily` for (date, entitlement_id) — atomic
    `ON CONFLICT DO UPDATE SET cost_cents = cost_cents + EXCLUDED.cost_cents,
    call_count = call_count + 1`.
  - Debit the cost against the brain's allowance period first, falling
    through to the org's `customer_credits_cents` as needed.

  Bucket logic:

  - **BYOK call** (`attrs.paid_by_org_id` non-nil) — the customer's
    own provider key paid for this call; the customer is billed
    directly by their provider. We don't touch our buckets. `paid_from`
    stays nil, `allowance_period_id` stays nil. Daily rollup still
    records the call for analytics.

  - **Platform call, allowance covers** — `paid_from = "allowance"`,
    `allowance_period_id = <period.id>`, `allowance_periods.consumed_cents`
    bumped by `cost_cents`.

  - **Platform call, allowance exhausted, customer credits cover** —
    `paid_from = "customer_credits"`, `allowance_period_id = nil`,
    `orgs.customer_credits_cents` decremented by `cost_cents`.

  - **Platform call, both buckets empty** — `paid_from = "platform"`,
    `allowance_period_id = nil`. We ate the cost out-of-pocket. This
    only happens for in-flight calls that were pre-flighted on a near-zero
    balance and then exceeded what was actually available. The pre-flight
    gate (Phase 2c) prevents new calls from starting in this state.

  The whole thing runs as one `Ecto.Multi` — any failure rolls all
  three writes back atomically. The inner SQL UPDATEs are guarded by
  WHERE clauses (`consumed + cost <= allowance`, `credits >= cost`)
  so concurrent calls can't lose updates or push buckets negative.

  Returns the inserted usage row, or `{:error, step, reason, changes}`
  on failure.
  """
  @spec record_inference({:harness, integer()}, map(), pos_integer() | 0) ::
          {:ok, Usage.t()} | {:error, atom(), term(), map()}
  def record_inference({:harness, harness_id}, attrs, cost_cents)
      when is_integer(harness_id) and is_integer(cost_cents) and cost_cents >= 0 do
    byok? = not is_nil(Map.get(attrs, :paid_by_org_id))
    today = DateTime.utc_now() |> DateTime.to_date()

    base_attrs =
      attrs
      |> Map.put(:harness_id, harness_id)
      |> Map.put(:cost_cents, cost_cents)

    Ecto.Multi.new()
    |> Ecto.Multi.run(:context, fn _repo, _ ->
      load_recording_context(harness_id, byok?, cost_cents)
    end)
    |> Ecto.Multi.insert(:usage, fn %{context: ctx} ->
      Usage.changeset(%Usage{}, Map.merge(base_attrs, ctx.usage_extras))
    end)
    |> Ecto.Multi.run(:daily, fn _repo, %{context: ctx} ->
      upsert_daily(ctx.entitlement_id, ctx.allowance_period_id, today, cost_cents)
    end)
    |> Repo.transaction()
    |> case do
      {:ok, %{usage: usage, context: ctx}} ->
        maybe_enqueue_auto_recharge(harness_id, ctx)
        {:ok, usage}

      {:error, step, reason, changes} ->
        {:error, step, reason, changes}
    end
  end

  # If the just-completed debit drained the customer_credits bucket
  # below the auto-recharge threshold, enqueue an Oban job to buy a
  # credit pack on the saved PM. Runs AFTER the transaction commits —
  # we don't want the worker to fire on a transaction that may roll
  # back. Worker is idempotent (minute-bucket idempotency_key) so
  # firing twice in the same minute is harmless.
  defp maybe_enqueue_auto_recharge(harness_id, %{
         usage_extras: %{paid_from: "customer_credits"}
       }) do
    case org_for_recharge(harness_id) do
      %Org{
        auto_recharge_enabled: true,
        customer_credits_cents: balance,
        auto_recharge_below_cents: threshold
      }
      when balance < threshold ->
        GBrain.Workers.AutoRechargeOrg.enqueue(org_id_for_harness_id(harness_id))

      _ ->
        :ok
    end
  rescue
    _ -> :ok
  end

  defp maybe_enqueue_auto_recharge(_harness_id, _ctx), do: :ok

  defp org_for_recharge(harness_id) do
    from(o in Org,
      join: h in Harness,
      on: h.id == ^harness_id,
      where: o.id == h.org_id
    )
    |> Repo.one()
  end

  # Resolves entitlement + period + bucket decision in one trip so the
  # Multi steps below get a clean struct without re-querying.
  defp load_recording_context(harness_id, byok?, cost_cents) do
    entitlement_id = entitlement_id_for_harness_id(harness_id)

    cond do
      # BYOK: customer's own provider billed them direct. Don't touch
      # our buckets, don't stamp paid_from.
      byok? ->
        no_bucket_context(entitlement_id)

      # Zero-cost call (upstream error before any token usage, or
      # unknown-model with no Pricing rate). Record for analytics +
      # call_count, but no bucket to charge.
      cost_cents == 0 ->
        no_bucket_context(entitlement_id)

      true ->
        period =
          entitlement_id && current_period_for_entitlement(entitlement_id)

        org_id = org_id_for_harness_id(harness_id)

        case debit(period, org_id, cost_cents) do
          {:ok, :allowance} ->
            {:ok,
             %{
               entitlement_id: entitlement_id,
               allowance_period_id: period.id,
               usage_extras: %{paid_from: "allowance", allowance_period_id: period.id}
             }}

          {:ok, {:customer_credits, _balance}} ->
            {:ok,
             %{
               entitlement_id: entitlement_id,
               allowance_period_id: nil,
               usage_extras: %{paid_from: "customer_credits", allowance_period_id: nil}
             }}

          {:error, :insufficient_credit} ->
            # We ate the cost. Record the call so we don't pretend it
            # didn't happen; pause flows higher up the stack.
            {:ok,
             %{
               entitlement_id: entitlement_id,
               allowance_period_id: nil,
               usage_extras: %{paid_from: "platform", allowance_period_id: nil}
             }}
        end
    end
  end

  defp no_bucket_context(entitlement_id) do
    {:ok,
     %{
       entitlement_id: entitlement_id,
       allowance_period_id: nil,
       usage_extras: %{paid_from: nil, allowance_period_id: nil}
     }}
  end

  # Per-day rollup. UPSERT pattern:
  #   INSERT (date, entitlement_id, period_id, cost_cents=cost, call_count=1)
  #   ON CONFLICT (date, entitlement_id) DO UPDATE SET
  #     cost_cents = inference_daily.cost_cents + EXCLUDED.cost_cents,
  #     call_count = inference_daily.call_count + 1,
  #     allowance_period_id = COALESCE(inference_daily.allowance_period_id,
  #                                    EXCLUDED.allowance_period_id),
  #     updated_at = $now
  #
  # The period_id COALESCE means we don't overwrite a previously-set
  # period for the same day with a nil if a later call (during the
  # rollover gap) doesn't know the period yet.
  defp upsert_daily(nil, _period_id, _date, _cost), do: {:ok, :no_entitlement}

  defp upsert_daily(entitlement_id, period_id, date, cost_cents) do
    now = DateTime.utc_now()

    {:ok, _} =
      Repo.query(
        """
        INSERT INTO inference_daily
          (date, entitlement_id, allowance_period_id, cost_cents, call_count, inserted_at, updated_at)
        VALUES ($1, $2, $3, $4, 1, $5, $5)
        ON CONFLICT (date, entitlement_id) DO UPDATE
          SET cost_cents = inference_daily.cost_cents + EXCLUDED.cost_cents,
              call_count = inference_daily.call_count + 1,
              allowance_period_id = COALESCE(inference_daily.allowance_period_id, EXCLUDED.allowance_period_id),
              updated_at = $5
        """,
        [date, entitlement_id, period_id, cost_cents, now]
      )

    {:ok, :upserted}
  end

  defp entitlement_id_for_harness_id(harness_id) do
    from(e in Entitlement, where: e.harness_id == ^harness_id, select: e.id)
    |> Repo.one()
  end

  defp org_id_for_harness_id(harness_id) do
    from(h in Harness, where: h.id == ^harness_id, select: h.org_id)
    |> Repo.one()
  end

  @doc """
  Pre-flight balance check. Returns `:ok` if the brain has at least
  `min_cents` available across its active allowance period and the
  org's customer_credits balance combined. Returns `:insufficient`
  otherwise.

  Used by the inference proxy before forwarding a call upstream — we
  don't know the actual cost until the response comes back, so we
  refuse to even attempt the call when both buckets are essentially
  empty. The default minimum (`:gbrain, :credits, :pre_flight_min_cents`,
  default 10 cents) is pessimistic: rejects calls that *would* have
  fit at zero-token but doesn't let near-empty balances spiral
  meaningfully negative.

  BYOK calls (the customer's provider key paying direct) bypass this
  gate — caller knows the call is BYOK from the `customer_key` row
  and skips the check.
  """
  @spec pre_flight_check({:harness, integer()}, pos_integer()) :: :ok | :insufficient
  def pre_flight_check({:harness, harness_id}, min_cents \\ nil)
      when is_integer(harness_id) do
    threshold = min_cents || default_pre_flight_min_cents()

    entitlement_id = entitlement_id_for_harness_id(harness_id)
    org_id = org_id_for_harness_id(harness_id)

    allowance_remaining =
      case entitlement_id && current_period_for_entitlement(entitlement_id) do
        nil -> 0
        period -> AllowancePeriod.remaining_cents(period)
      end

    customer_credits = customer_credits_for_org(org_id)

    if allowance_remaining + customer_credits >= threshold do
      :ok
    else
      :insufficient
    end
  end

  defp customer_credits_for_org(nil), do: 0

  defp customer_credits_for_org(org_id) do
    from(o in Org, where: o.id == ^org_id, select: o.customer_credits_cents)
    |> Repo.one()
    |> Kernel.||(0)
  end

  defp default_pre_flight_min_cents do
    Application.get_env(:gbrain, :credits, [])
    |> Keyword.get(:pre_flight_min_cents, 10)
  end

  # === Subscription / period lifecycle =================================

  @doc """
  Find-or-mint the allowance period that corresponds to a Stripe
  invoice. Called from the `invoice.upcoming` and `invoice.paid`
  webhook handlers.

  - On `invoice.upcoming`: invoice is created ~3 days before the
    period starts. We mint the period eagerly so when `now()` crosses
    `period_start_at`, the brain has a row to spend against.
  - On `invoice.paid`: the row already exists from upcoming (or didn't
    if upcoming was missed); update or insert. Idempotent — multiple
    deliveries land on the same row.

  Allowance is snapshotted from the entitlement's current
  `allowance_cents` (admin overrides apply going forward).
  """
  @spec mint_or_mark_period_for_subscription(String.t(), DateTime.t(), DateTime.t(), String.t()) ::
          {:ok, AllowancePeriod.t()} | {:error, :no_entitlement} | {:error, Ecto.Changeset.t()}
  def mint_or_mark_period_for_subscription(
        stripe_subscription_id,
        period_start_at,
        period_end_at,
        stripe_invoice_id
      ) do
    case entitlement_for_subscription(stripe_subscription_id) do
      nil ->
        {:error, :no_entitlement}

      %Entitlement{} = ent ->
        allowance_cents = ent.allowance_cents || 0

        attrs = %{
          period_start_at: period_start_at,
          period_end_at: period_end_at,
          allowance_cents: allowance_cents,
          stripe_invoice_id: stripe_invoice_id
        }

        case Repo.get_by(AllowancePeriod,
               entitlement_id: ent.id,
               period_start_at: period_start_at
             ) do
          nil ->
            mint_period(ent, attrs)

          %AllowancePeriod{} = existing ->
            existing
            |> AllowancePeriod.changeset(%{stripe_invoice_id: stripe_invoice_id})
            |> Repo.update()
        end
    end
  end

  @doc """
  Set `fraud_hold_until` on the org if this is the first paid invoice.
  72h hold prevents auto-recharge from firing for brand-new customers
  who might be testing stolen cards.
  """
  @spec maybe_start_fraud_hold(integer()) :: :ok
  def maybe_start_fraud_hold(org_id) when is_integer(org_id) do
    # First paid invoice = first allowance_periods row for any
    # entitlement owned by this org. Check by counting periods linked
    # via entitlement → harness → org.
    count = period_count_for_org(org_id)

    if count <= 1 do
      hold_until = DateTime.utc_now() |> DateTime.add(72 * 60 * 60, :second)

      from(o in Org, where: o.id == ^org_id and is_nil(o.fraud_hold_until))
      |> Repo.update_all(set: [fraud_hold_until: hold_until, updated_at: DateTime.utc_now()])
    end

    :ok
  end

  defp period_count_for_org(org_id) do
    from(p in AllowancePeriod,
      join: e in Entitlement,
      on: e.id == p.entitlement_id,
      join: h in Harness,
      on: h.id == e.harness_id,
      where: h.org_id == ^org_id,
      select: count()
    )
    |> Repo.one()
  end

  @doc """
  Freeze customer-credit operations on an org. Called when a Stripe
  dispute lands — halts inference debit and any auto-recharge until
  staff clears the flag. Idempotent.
  """
  @spec freeze_org_credits(integer(), String.t()) :: :ok
  def freeze_org_credits(org_id, reason) when is_integer(org_id) and is_binary(reason) do
    from(o in Org, where: o.id == ^org_id)
    |> Repo.update_all(
      set: [credit_frozen: true, credit_frozen_reason: reason, updated_at: DateTime.utc_now()]
    )

    :ok
  end

  @doc """
  Reverse a credit-pack deposit because Stripe issued a dispute or refund
  against the charge that funded it. Looks up the original deposit by
  `stripe_charge_id`, then writes a `kind="refunded"` ledger row with a
  negative amount and debits `customer_credits_cents` by the same.

  Idempotent via `idempotency_key = "dispute:<dispute_id>"` (unique on
  the table). Re-deliveries of the dispute event no-op.

  Returns:
  - `{:ok, %{amount_cents: n, balance_cents: b}}` when a matching deposit
    was found and reversed.
  - `{:ok, :duplicate}` if this dispute already reversed something.
  - `{:ok, :no_match}` when no credit transaction matches the charge —
    typical for disputes on subscription invoice charges, which never
    deposited customer credits. Caller should still freeze the org.
  """
  @spec reverse_deposit_for_dispute(String.t(), String.t()) ::
          {:ok, %{amount_cents: integer(), balance_cents: integer()}}
          | {:ok, :duplicate}
          | {:ok, :no_match}
          | {:error, term()}
  def reverse_deposit_for_dispute(charge_id, dispute_id)
      when is_binary(charge_id) and is_binary(dispute_id) do
    # Filter to deposit rows only. After the first successful reversal,
    # there are two rows tied to this charge (deposit + refund) — the
    # second-delivery lookup would match both. The refund kind is excluded
    # so the dedup path goes through idempotency_key instead.
    deposit_query =
      from(t in CreditTransaction,
        where: t.stripe_charge_id == ^charge_id,
        where: t.kind in ["purchased", "auto_recharged"]
      )

    case Repo.one(deposit_query) do
      nil ->
        {:ok, :no_match}

      %CreditTransaction{} = original ->
        idempotency_key = "dispute:" <> dispute_id

        attrs = %{
          org_id: original.org_id,
          kind: "refunded",
          amount_cents: -original.amount_cents,
          source: "stripe_refund",
          idempotency_key: idempotency_key,
          stripe_charge_id: charge_id,
          stripe_payment_intent_id: original.stripe_payment_intent_id,
          metadata: %{
            "dispute_id" => dispute_id,
            "reversed_transaction_id" => original.id
          }
        }

        Ecto.Multi.new()
        |> Ecto.Multi.insert(
          :transaction,
          CreditTransaction.changeset(%CreditTransaction{}, attrs)
        )
        |> Ecto.Multi.run(:balance, fn _repo, _ ->
          now = DateTime.utc_now()

          {:ok, %{num_rows: 1, rows: [[new_balance]]}} =
            Repo.query(
              """
              UPDATE orgs
                 SET customer_credits_cents = customer_credits_cents + $1, updated_at = $2
               WHERE id = $3
              RETURNING customer_credits_cents
              """,
              [-original.amount_cents, now, original.org_id]
            )

          {:ok, new_balance}
        end)
        |> Repo.transaction()
        |> case do
          {:ok, %{balance: balance}} ->
            {:ok, %{amount_cents: original.amount_cents, balance_cents: balance}}

          {:error, :transaction, %Ecto.Changeset{errors: [idempotency_key: _]}, _} ->
            {:ok, :duplicate}

          {:error, _, reason, _} ->
            {:error, reason}
        end
    end
  end

  defp entitlement_for_subscription(stripe_subscription_id) do
    from(e in Entitlement, where: e.stripe_subscription_id == ^stripe_subscription_id)
    |> Repo.one()
  end

  @doc """
  Find the org that owns the brain for a given Stripe subscription.
  Used by webhook handlers to identify which org's customer_credits
  should be debited / fraud-held / frozen.
  """
  @spec org_id_for_subscription(String.t()) :: integer() | nil
  def org_id_for_subscription(stripe_subscription_id) when is_binary(stripe_subscription_id) do
    from(e in Entitlement,
      join: h in Harness,
      on: h.id == e.harness_id,
      where: e.stripe_subscription_id == ^stripe_subscription_id,
      select: h.org_id
    )
    |> Repo.one()
  end
end
