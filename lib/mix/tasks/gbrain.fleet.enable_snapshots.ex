defmodule Mix.Tasks.Gbrain.Fleet.EnableSnapshots do
  @moduledoc """
  One-shot back-fill: enable daily Fly volume snapshots on every
  live tenant volume in the fleet.

      mix gbrain.fleet.enable_snapshots                 # use the default retention
      mix gbrain.fleet.enable_snapshots --retention 14  # override to 14 days
      mix gbrain.fleet.enable_snapshots --dry-run       # report current state, change nothing

  New volumes get snapshots automatically at create time — see
  `Adapters.Fly.create_volume/2`. This task exists for the volumes
  that already existed before the create-time default landed.

  Idempotent: re-runs are cheap (one GET per volume; PUT only fires
  when the current retention differs from the desired). Safe to
  re-run after a redeploy or on every operator cycle.

  Per `docs/operating-targets.md`, drive against a deployed target
  with `./gb`:

      ./gb staging mix gbrain.fleet.enable_snapshots
      ./gb production mix gbrain.fleet.enable_snapshots

  Implementation in `GBrain.Fleet.Snapshots`. Runbook:
  `docs/runbooks/tenant-volume-snapshots.md`.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Enable daily Fly volume snapshots fleet-wide (idempotent)"

  @switches [retention: :integer, dry_run: :boolean]
  @aliases [n: :dry_run]

  @impl Mix.Task
  def run(args) do
    {opts, _, invalid} = OptionParser.parse(args, strict: @switches, aliases: @aliases)
    if invalid != [], do: Mix.raise("Unknown options: #{inspect(invalid)}")

    Mix.Task.run("app.start")

    retention =
      Keyword.get(opts, :retention) || GBrain.Machines.default_snapshot_retention_days()

    cond do
      is_nil(retention) ->
        Mix.shell().info(
          "[snapshots] active adapter has no snapshot concept (likely Docker dev). Nothing to do."
        )

      Keyword.get(opts, :dry_run) ->
        plan(retention)

      true ->
        execute(retention)
    end
  end

  defp plan(retention) do
    machines = GBrain.Machines.list_with_volumes()
    total = length(machines)

    Mix.shell().info("[snapshots] dry-run — desired retention: #{retention} day(s)")
    Mix.shell().info("[snapshots] machines with resolvable volumes: #{total}")

    Enum.each(machines, fn m ->
      vol = m.fly_detail && m.fly_detail.volume_id
      Mix.shell().info("  machine ##{m.id}  volume=#{inspect(vol)}  app=gbrain-app-#{m.id}")
    end)

    Mix.shell().info("[snapshots] no changes applied (--dry-run).")
  end

  defp execute(retention) do
    Mix.shell().info("[snapshots] desired retention: #{retention} day(s)")
    Mix.shell().info("[snapshots] enumerating live Fly volumes …")

    results = GBrain.Fleet.Snapshots.enable(retention_days: retention)
    by = GBrain.Fleet.Snapshots.by_status(results)

    Mix.shell().info("")
    Mix.shell().info("[snapshots] results across #{length(results)} volume(s):")
    Mix.shell().info("  updated     : #{length(by.updated)}")
    Mix.shell().info("  already-set : #{length(by.already_set)}")
    Mix.shell().info("  no-volume   : #{length(by.no_volume)}")
    Mix.shell().info("  error       : #{length(by.error)}")

    if by.updated != [] do
      Mix.shell().info("")
      Mix.shell().info("Updated:")

      Enum.each(by.updated, fn r ->
        Mix.shell().info(
          "  machine ##{r.machine_id}  volume=#{r.volume_id}  retention=#{r.retention_days}d"
        )
      end)
    end

    if by.error != [] do
      Mix.shell().info("")
      Mix.shell().info("Errors (re-run safe to retry):")

      Enum.each(by.error, fn r ->
        Mix.shell().info(
          "  machine ##{r.machine_id}  volume=#{inspect(r.volume_id)}  " <>
            "reason=#{inspect(r.reason)}"
        )
      end)
    end

    if by.no_volume != [] do
      Mix.shell().info("")
      Mix.shell().info("Skipped (no resolvable volume id — usually mid-provision):")

      Enum.each(by.no_volume, fn r ->
        Mix.shell().info("  machine ##{r.machine_id}  reason=#{inspect(r.reason)}")
      end)
    end

    if by.error != [] do
      Mix.shell().info("")
      Mix.shell().info("[snapshots] completed with errors — re-run after triaging.")
      # Exit non-zero so wrapper scripts and CI see the failure.
      exit({:shutdown, 1})
    else
      Mix.shell().info("")
      Mix.shell().info("[snapshots] done.")
    end
  end
end
