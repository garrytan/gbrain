defmodule GBrain.Workers.MeteringReconcile do
  @moduledoc """
  Nightly metering reconciliation. Checks three identities that must
  hold for every org with credit activity, and screams loudly if any
  of them don't.

  The identities:

    1. **Customer-credits balance vs ledger.**
       `orgs.customer_credits_cents` must equal
       `Σ(deposits) − Σ(usage where paid_from = "customer_credits")`.

    2. **Allowance period cache vs granular ledger.**
       `allowance_periods.consumed_cents` must equal
       `Σ(inference_usage.cost_cents WHERE allowance_period_id = period.id
         AND paid_from = "allowance")`.

    3. **Daily rollup vs granular ledger.**
       `inference_daily.cost_cents` for (date, entitlement_id) must
       equal `Σ(inference_usage.cost_cents WHERE entitlement_id = …
       AND DATE(inserted_at) = …)`.

  Why three: each running counter (`customer_credits_cents`,
  `consumed_cents`, `inference_daily.cost_cents`) is a cache that
  speeds up reads. Each is maintained by an Ecto.Multi alongside its
  granular writes. If a multi commits the granular row but the
  counter update fails — or a manual `UPDATE` bypasses `Credits` — the
  cache and the ledger silently disagree. The recon job is how that
  drift surfaces while it's still small.

  Drift is logged at error level (lands in Sentry on deployed targets)
  with structured metadata so an operator can find the affected org +
  the drift magnitude without re-running the job. The worker itself
  always returns `:ok` — Oban shouldn't retry a "I found drift" run,
  the operator does.

  Run on demand: `mix gbrain.billing.reconcile`. Scheduled via Oban
  Cron (see `config/runtime.exs`).
  """
  use Oban.Worker, queue: :billing, max_attempts: 1

  require Logger
  import Ecto.Query

  alias GBrain.Credits.{AllowancePeriod, CreditTransaction}
  alias GBrain.Inference.Usage
  alias GBrain.Orgs.Org
  alias GBrain.Repo

  @impl Oban.Worker
  def perform(%Oban.Job{}) do
    run()
    :ok
  end

  @doc """
  Run the full reconciliation pass. Returns a report map suitable for
  printing or asserting on in tests.

      %{
        orgs_checked: 17,
        balance_drift: [{org_id, expected_cents, actual_cents, drift_cents}, …],
        period_drift: [{period_id, expected, actual, drift}, …],
        daily_drift:  [{date, entitlement_id, expected, actual, drift}, …]
      }
  """
  @spec run() :: map()
  def run do
    balance = check_balances()
    period = check_periods()
    daily = check_daily()

    report = %{
      orgs_checked: balance.checked,
      balance_drift: balance.drift,
      period_drift: period.drift,
      daily_drift: daily.drift
    }

    if balance.drift != [] or period.drift != [] or daily.drift != [] do
      emit_alert(report)
    else
      Logger.info(
        "[metering.reconcile] clean — orgs=#{balance.checked} periods=#{period.checked} " <>
          "daily_rows=#{daily.checked}"
      )
    end

    report
  end

  # ── balance identity ──────────────────────────────────────────────

  defp check_balances do
    org_ids =
      from(t in CreditTransaction, distinct: true, select: t.org_id)
      |> Repo.all()

    drift =
      for org_id <- org_ids,
          {expected, actual} = compute_balance(org_id),
          diff = actual - expected,
          diff != 0 do
        {org_id, expected, actual, diff}
      end

    %{checked: length(org_ids), drift: drift}
  end

  defp compute_balance(org_id) do
    deposits =
      from(t in CreditTransaction,
        where: t.org_id == ^org_id and t.kind in ["purchased", "auto_recharged", "admin_grant"],
        select: coalesce(sum(t.amount_cents), 0)
      )
      |> Repo.one()

    refunds =
      from(t in CreditTransaction,
        where: t.org_id == ^org_id and t.kind == "refunded",
        select: coalesce(sum(t.amount_cents), 0)
      )
      |> Repo.one()

    consumed =
      from(u in Usage,
        where: u.paid_from == "customer_credits",
        join: h in assoc(u, :harness),
        where: h.org_id == ^org_id,
        select: coalesce(sum(u.cost_cents), 0)
      )
      |> Repo.one()

    actual =
      from(o in Org, where: o.id == ^org_id, select: o.customer_credits_cents)
      |> Repo.one()

    {deposits + refunds - consumed, actual || 0}
  end

  # ── period identity ───────────────────────────────────────────────

  defp check_periods do
    rows =
      from(p in AllowancePeriod,
        left_join: u in Usage,
        on: u.allowance_period_id == p.id and u.paid_from == "allowance",
        group_by: [p.id, p.consumed_cents],
        select: {p.id, p.consumed_cents, coalesce(sum(u.cost_cents), 0)}
      )
      |> Repo.all()

    drift =
      for {period_id, cached, granular} <- rows,
          diff = cached - granular,
          diff != 0 do
        {period_id, granular, cached, diff}
      end

    %{checked: length(rows), drift: drift}
  end

  # ── daily-rollup identity ─────────────────────────────────────────

  # `inference_daily` is a denormalized rollup of `inference_usage` by
  # (date, entitlement_id). Reconcile each daily row against the
  # granular sum.
  defp check_daily do
    {:ok, %{rows: daily_rows}} =
      Repo.query("""
      SELECT
        d.date::text,
        d.entitlement_id,
        d.cost_cents,
        d.call_count,
        COALESCE(SUM(u.cost_cents)::int, 0) AS granular_cost,
        COUNT(u.id) AS granular_count
      FROM inference_daily d
      LEFT JOIN inference_usage u
        ON DATE(u.inserted_at AT TIME ZONE 'UTC') = d.date
       AND EXISTS (
         SELECT 1 FROM harness_entitlements e
         WHERE e.id = d.entitlement_id
           AND e.harness_id = u.harness_id
       )
      GROUP BY d.date, d.entitlement_id, d.cost_cents, d.call_count
      """)

    drift =
      for [date, ent_id, cached_cost, _cached_n, granular_cost, _granular_n] <- daily_rows,
          diff = cached_cost - granular_cost,
          diff != 0 do
        {date, ent_id, granular_cost, cached_cost, diff}
      end

    %{checked: length(daily_rows), drift: drift}
  end

  # ── alerting ──────────────────────────────────────────────────────

  defp emit_alert(report) do
    Logger.error(
      "[metering.reconcile] drift detected — " <>
        "balance=#{length(report.balance_drift)} " <>
        "period=#{length(report.period_drift)} " <>
        "daily=#{length(report.daily_drift)}",
      sentry_tags: %{metering_drift: "true"},
      drift_report: inspect(report, pretty: true)
    )

    :telemetry.execute(
      [:gbrain, :metering, :reconcile_drift],
      %{
        balance_count: length(report.balance_drift),
        period_count: length(report.period_drift),
        daily_count: length(report.daily_drift)
      },
      %{report: report}
    )

    :ok
  end
end
