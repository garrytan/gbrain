defmodule Mix.Tasks.Gbrain.Billing.Reconcile do
  @moduledoc """
  Run the full metering reconciliation pass on demand. Same checks the
  nightly Oban worker runs — useful for "did that deploy break
  anything?" or "the recon job alerted; what's the damage?"

  ## Usage

      mix gbrain.billing.reconcile

  Exits non-zero if any drift was found, so this can be wired into a
  staging post-deploy gate.

  See `GBrain.Workers.MeteringReconcile` for the identity definitions.
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Reconcile every metering cache against the granular ledger"

  def run(_args) do
    Mix.Task.run("app.start")

    report = GBrain.Workers.MeteringReconcile.run()

    Mix.shell().info("""

    ── Metering reconciliation ──

      Orgs checked        : #{report.orgs_checked}
      Balance drift rows  : #{length(report.balance_drift)}
      Period drift rows   : #{length(report.period_drift)}
      Daily drift rows    : #{length(report.daily_drift)}
    """)

    cond do
      report.balance_drift == [] and report.period_drift == [] and report.daily_drift == [] ->
        Mix.shell().info("✓ Clean.")

      true ->
        Mix.shell().error("\n⚠ Drift detected — see structured log for details.")

        for {org_id, expected, actual, diff} <- report.balance_drift do
          Mix.shell().error(
            "  org=#{org_id} balance: expected=#{expected} actual=#{actual} diff=#{diff}"
          )
        end

        for {period_id, expected, actual, diff} <- report.period_drift do
          Mix.shell().error(
            "  period=#{period_id} consumed: expected=#{expected} actual=#{actual} diff=#{diff}"
          )
        end

        for {date, ent_id, expected, actual, diff} <- report.daily_drift do
          Mix.shell().error(
            "  daily=#{date}/ent#{ent_id} cost: expected=#{expected} actual=#{actual} diff=#{diff}"
          )
        end

        exit({:shutdown, 1})
    end
  end
end
