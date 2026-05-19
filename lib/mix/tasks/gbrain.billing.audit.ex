defmodule Mix.Tasks.Gbrain.Billing.Audit do
  @moduledoc """
  Audit an org's credit accounting. Reconciles the running balance on
  `orgs.customer_credits_cents` against the `credit_transactions`
  ledger (deposits/refunds) minus inference consumption out of the
  customer_credits bucket.

  ## Usage

      mix gbrain.billing.audit ORG=42

  Reports drift — if any. The ledger is authoritative; the running
  counter is a cache. Drift means a bug somewhere in the multi-write
  flow (or a manual `UPDATE` that bypassed `Credits`). Fix the cause
  before clobbering the cache.
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  alias GBrain.Credits.CreditTransaction
  alias GBrain.Inference.Usage
  alias GBrain.Orgs.Org
  alias GBrain.Repo

  import Ecto.Query

  @shortdoc "Reconcile an org's credit balance against the ledger"

  def run(args) do
    Mix.Task.run("app.start")

    org_id =
      case args |> arg("ORG") |> Integer.parse() do
        {n, ""} -> n
        _ -> Mix.raise("ORG=<id> is required (an integer org id)")
      end

    org =
      Repo.get(Org, org_id) ||
        Mix.raise("org #{org_id} not found")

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

    expected = deposits + refunds - consumed
    actual = org.customer_credits_cents
    drift = actual - expected

    Mix.shell().info("""

    ── Billing audit — org #{org_id} (#{org.name}) ──

      Deposits   :  #{format(deposits)}     (purchased + auto_recharged + admin_grant)
      Refunds    :  #{format(refunds)}      (kind = refunded; negative amounts)
      Consumed   :  -#{format(consumed)}    (inference_usage WHERE paid_from = customer_credits)
      ─────────────────
      Expected   :  #{format(expected)}
      Actual     :  #{format(actual)}
      Drift      :  #{format(drift)}

    """)

    cond do
      drift == 0 ->
        Mix.shell().info("✓ Clean. Cache matches the ledger.")

      true ->
        Mix.shell().error(
          "⚠ Drift detected. Cache disagrees with ledger by #{format(drift)}. " <>
            "Investigate the cause — the ledger is authoritative. Don't clobber the cache " <>
            "until you've found the bug."
        )
    end
  end

  defp arg(args, key) do
    Enum.find_value(args, "", fn arg ->
      case String.split(arg, "=", parts: 2) do
        [^key, val] -> val
        _ -> nil
      end
    end)
  end

  defp format(cents) when is_integer(cents) do
    sign = if cents < 0, do: "-", else: ""
    abs = abs(cents)

    "#{sign}$#{div(abs, 100)}.#{rem(abs, 100) |> Integer.to_string() |> String.pad_leading(2, "0")}"
  end
end
