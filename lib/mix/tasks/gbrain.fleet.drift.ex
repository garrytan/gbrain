defmodule Mix.Tasks.Gbrain.Fleet.Drift do
  @moduledoc """
  Print every harness whose machine row diverges from its
  entitlement on a runtime field (docker_image, fly_size, memory_mb,
  volume_gb).

      mix gbrain.fleet.drift

  Read-only — no state is changed. Aligned and unknown (one-sided
  nil) rows are filtered out; output is signal-only. See
  `GBrain.Fleet.Drift.scan_runtime_config/0` for the comparison rules
  and `docs/plans/decouple-brain-config-from-plans.md` for the design.

  Pairs with `/ministry/machines/drift` for the LiveView surface. Both call
  the same scan function.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Print entitlement-vs-machine drift across the fleet"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    reports = GBrain.Fleet.Drift.scan_runtime_config()

    case reports do
      [] ->
        Mix.shell().info(
          "[drift] no drift detected — every brain's machine matches its entitlement."
        )

      reports ->
        Mix.shell().info("[drift] #{length(reports)} brain(s) with runtime drift:")
        Enum.each(reports, &print_report/1)
    end
  end

  defp print_report(%{harness: h, org: o, drifts: drifts}) do
    org_label = o && " (org #{o.id} #{inspect(o.name)})"
    Mix.shell().info("\n  harness #{h.id} #{inspect(h.name)}#{org_label}")

    Enum.each(drifts, fn d ->
      Mix.shell().info(
        "    #{String.pad_trailing(Atom.to_string(d.field), 14)} entitled=#{inspect(d.expected)}  running=#{inspect(d.actual)}"
      )
    end)
  end
end
