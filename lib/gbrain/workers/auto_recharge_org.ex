defmodule GBrain.Workers.AutoRechargeOrg do
  @moduledoc """
  Oban worker that buys a credit pack on the org's saved payment method
  when their balance has dropped below `auto_recharge_below_cents`.

  Triggered from `Credits.maybe_enqueue_auto_recharge/2` immediately
  after a `:customer_credits` debit pushes the balance under the
  threshold. The worker runs the eligibility checks (concurrency-safe)
  and then asks Stripe to charge the saved card off-session.

  Eligibility gates (in order — first failure short-circuits):

    1. **Auto-recharge enabled**. Org may have toggled it off.
    2. **Fraud hold cleared**. First 72h after first paid invoice =
       no auto-recharge. Forces a returning human + manual top-up
       before we start auto-charging.
    3. **Credits not frozen**. Active Stripe dispute = halted.
    4. **Velocity cap**. Max 3 successful auto-recharges per org per
       24h. Past that, pause + log.
    5. **Bucket idempotency**. Write a pending `credit_transactions`
       row keyed on the minute-bucket idempotency_key. If a row with
       that key already exists, another worker already started this
       recharge — bail.
    6. **Stripe Customer on file**. Need the saved PM. Anonymous user
       = nothing to charge.

  Then call Stripe's PaymentIntent API off-session. The actual deposit
  to `orgs.customer_credits_cents` happens in the
  `payment_intent.succeeded` webhook handler (same path as manual
  top-ups). On `requires_action`, the customer needs a 3DS challenge
  — we log and let the webhook drive the rest.

  See `docs/plans/stripe-metering.md`.
  """
  use Oban.Worker, queue: :billing, max_attempts: 3

  require Logger

  alias GBrain.Credits.CreditTransaction
  alias GBrain.Customers
  alias GBrain.Orgs.Org
  alias GBrain.Repo

  import Ecto.Query

  @velocity_window_hours 24
  @velocity_max 3

  # Stripe client looked up at runtime so tests can swap in a stub
  # without HTTP. Defaults to the real `GBrain.Billing.Stripe`.
  defp stripe, do: Application.get_env(:gbrain, :stripe_module, GBrain.Billing.Stripe)

  @impl Oban.Worker
  def perform(%Oban.Job{args: %{"org_id" => org_id, "bucket_key" => bucket_key}})
      when is_integer(org_id) and is_binary(bucket_key) do
    with {:ok, org} <- load_org(org_id),
         :ok <- check_enabled(org),
         :ok <- check_fraud_hold(org),
         :ok <- check_not_frozen(org),
         :ok <- check_velocity(org_id),
         :ok <- claim_idempotency(org_id, bucket_key),
         {:ok, customer_id} <- fetch_stripe_customer_id(org) do
      attempt_recharge(org_id, customer_id, bucket_key)
    else
      {:skip, reason} ->
        Logger.info("[auto-recharge] org=#{org_id} skipped: #{reason}")
        :ok

      {:error, reason} ->
        Logger.warning("[auto-recharge] org=#{org_id} error: #{inspect(reason)}")
        # Don't retry on logical errors (no PM, fraud hold, etc).
        # Stripe transport errors will retry via Oban max_attempts.
        :ok
    end
  end

  # ── pipeline steps ────────────────────────────────────────────────

  defp load_org(org_id) do
    case Repo.get(Org, org_id) do
      nil -> {:skip, "org #{org_id} not found"}
      %Org{} = org -> {:ok, org}
    end
  end

  defp check_enabled(%Org{auto_recharge_enabled: true}), do: :ok
  defp check_enabled(_), do: {:skip, "auto_recharge_enabled is false"}

  defp check_fraud_hold(%Org{fraud_hold_until: nil}), do: :ok

  defp check_fraud_hold(%Org{fraud_hold_until: until}) do
    if DateTime.compare(DateTime.utc_now(), until) == :gt do
      :ok
    else
      {:skip, "fraud_hold_until=#{until} not yet elapsed"}
    end
  end

  defp check_not_frozen(%Org{credit_frozen: true}), do: {:skip, "credit_frozen is true"}
  defp check_not_frozen(_), do: :ok

  defp check_velocity(org_id) do
    cutoff = DateTime.utc_now() |> DateTime.add(-@velocity_window_hours * 60 * 60, :second)

    count =
      from(t in CreditTransaction,
        where:
          t.org_id == ^org_id and
            t.kind == "auto_recharged" and
            t.inserted_at >= ^cutoff,
        select: count()
      )
      |> Repo.one()

    if count >= @velocity_max do
      {:skip, "velocity cap: #{count} auto-recharges in last #{@velocity_window_hours}h"}
    else
      :ok
    end
  end

  # Pre-write a `pending` credit_transactions row keyed on the
  # minute-bucket idempotency_key. If two workers race for the same
  # bucket, one INSERT succeeds and the other gets a unique constraint
  # violation → bail. Real deposit (amount > 0, real PI id) replaces
  # this row from the webhook handler. Until then, this row carries
  # amount_cents=0 as a placeholder.
  defp claim_idempotency(org_id, bucket_key) do
    cs =
      CreditTransaction.changeset(%CreditTransaction{}, %{
        org_id: org_id,
        kind: "auto_recharged",
        # placeholder amount; webhook overwrites with the real value
        amount_cents: 0,
        source: "stripe_off_session",
        idempotency_key: bucket_key,
        metadata: %{"stage" => "claimed"}
      })

    case Repo.insert(cs) do
      {:ok, _} ->
        :ok

      {:error, %Ecto.Changeset{errors: errors}} ->
        if Keyword.has_key?(errors, :idempotency_key) do
          {:skip, "idempotency_key #{bucket_key} already claimed"}
        else
          {:error, errors}
        end
    end
  end

  defp fetch_stripe_customer_id(%Org{payor_user_id: nil}),
    do: {:skip, "org has no payor_user_id"}

  defp fetch_stripe_customer_id(%Org{payor_user_id: user_id}) do
    case Customers.get_for_user(user_id) do
      nil ->
        {:skip, "no Stripe Customer for payor user #{user_id} (no prior payment)"}

      %{stripe_customer_id: id} when is_binary(id) and id != "" ->
        {:ok, id}

      _ ->
        {:skip, "Stripe Customer row exists but stripe_customer_id is blank"}
    end
  end

  defp attempt_recharge(org_id, customer_id, bucket_key) do
    case stripe().create_off_session_credit_pack_intent(customer_id, org_id, bucket_key) do
      {:ok, %{"status" => "succeeded", "id" => pi_id}} ->
        Logger.info(
          "[auto-recharge] org=#{org_id} PaymentIntent #{pi_id} succeeded — " <>
            "webhook will deposit credit"
        )

        :ok

      {:ok, %{"status" => "requires_action", "id" => pi_id}} ->
        Logger.warning(
          "[auto-recharge] org=#{org_id} PaymentIntent #{pi_id} requires_action — " <>
            "3DS challenge will be emailed to customer; deposit pending confirmation"
        )

        :ok

      {:ok, %{"status" => status, "id" => pi_id}} ->
        Logger.warning(
          "[auto-recharge] org=#{org_id} PaymentIntent #{pi_id} unexpected status=#{status}"
        )

        :ok

      {:error, reason} ->
        Logger.error("[auto-recharge] org=#{org_id} Stripe error: #{inspect(reason)}")
        # Oban retries via max_attempts — transient transport errors get
        # another chance, logical errors will fail consistently.
        {:error, reason}
    end
  end

  # ── External API ──────────────────────────────────────────────────

  @doc """
  Enqueue an auto-recharge attempt for an org. Idempotent within the
  same minute — if two debits both push balance below threshold in
  the same minute, only one job actually runs (the second's
  idempotency_key clash short-circuits inside the worker).
  """
  @spec enqueue(integer()) :: {:ok, Oban.Job.t()} | {:error, term()} | :discard
  def enqueue(org_id) when is_integer(org_id) do
    bucket = div(System.system_time(:second), 60)
    bucket_key = "recharge:#{org_id}:#{bucket}"

    %{org_id: org_id, bucket_key: bucket_key}
    |> new()
    |> Oban.insert()
  end
end
