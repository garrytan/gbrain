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
end
