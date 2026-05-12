defmodule Mix.Tasks.Gbrain.Fleet.Upgrade do
  @moduledoc """
  Operator-driven rolling upgrade of drifted tenants.

      mix gbrain.fleet.upgrade               # plan + roll
      mix gbrain.fleet.upgrade --plan        # report only, take no action
      mix gbrain.fleet.upgrade --max-wait 600  # seconds to wait per wave

  Walks the wave plan from `Fleet.Upgrades`:

      wave 1 (canary)  → 1 machine
      wave 2           → 5%  (min 2)
      wave 3           → 25% (min 5)
      wave 4           → rest

  Between waves: poll `Machines.health_map_for/1` until every member
  of the just-rolled wave is `:healthy`. If any wave member regresses
  to `:unreachable` or `:degraded` past `--max-wait`, HALT and report.
  Operator decides whether to roll the plan pin back, kill stuck
  tenants, or re-issue.

  Synchronous and chatty by design — phase 4 is for operators
  driving from a terminal. Phase 6 wraps this same orchestration
  in the admin UI.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Roll drifted tenants forward to their plan's pinned image"

  @switches [plan: :boolean, max_wait: :integer]
  @default_max_wait 300

  @impl Mix.Task
  def run(args) do
    {opts, _, invalid} = OptionParser.parse(args, strict: @switches)
    if invalid != [], do: Mix.raise("Unknown options: #{inspect(invalid)}")

    Mix.Task.run("app.start")

    drifted = GBrain.Fleet.Upgrades.actionable_drift()
    total = length(drifted)

    info("== Fleet rolling upgrade ==")
    info("Drifted (actionable) tenants: #{total}")

    if total == 0 do
      info("Nothing to do.")
      :ok
    else
      preview(drifted, total)

      if opts[:plan] do
        info("(plan mode — taking no action)")
        :ok
      else
        max_wait = opts[:max_wait] || @default_max_wait
        execute(drifted, total, max_wait)
      end
    end
  end

  defp preview(drifted, total) do
    info("")
    info("Wave plan:")

    Enum.each(1..4, fn wave_index ->
      cap = GBrain.Fleet.Upgrades.wave_cap(wave_index, total)
      info("  wave #{wave_index}: through #{cap} of #{total}")
    end)

    info("")
    info("Drifted set (deterministic order):")

    drifted
    |> Enum.sort_by(&{Atom.to_string(&1.kind), &1.owner_id})
    |> Enum.with_index(1)
    |> Enum.each(fn {row, idx} ->
      info(
        "  #{idx}. #{row.kind} ##{row.owner_id} #{row.owner_name} — " <>
          "running=#{row.running || "<nil>"} → expected=#{row.expected || "<nil>"}"
      )
    end)
  end

  defp execute(drifted, total, max_wait) do
    Enum.reduce_while(1..4, 0, fn wave_index, already_done ->
      wave = GBrain.Fleet.Upgrades.select_wave(drifted, wave_index, total, already_done)

      if wave == [] do
        info("")
        info("Wave #{wave_index}: nothing left to do.")
        {:cont, already_done}
      else
        case run_wave(wave_index, wave, max_wait) do
          :ok ->
            {:cont, already_done + length(wave)}

          :halt ->
            Mix.raise("Rolling upgrade halted at wave #{wave_index}.")
        end
      end
    end)

    info("")
    info("✓ All waves complete.")
    :ok
  end

  defp run_wave(wave_index, wave, max_wait) do
    info("")
    info("== Wave #{wave_index} (#{length(wave)} machines) ==")

    Enum.each(wave, fn row ->
      info(
        "  → rolling #{row.kind} ##{row.owner_id} #{row.owner_name} (machine ##{row.machine_id})"
      )

      case GBrain.Fleet.Upgrades.roll(row) do
        :ok ->
          info("    ok")

        {:error, reason} ->
          info("    ERROR: #{inspect(reason)}")
      end
    end)

    info("  waiting for wave to settle (max #{max_wait}s)…")
    wait_for_wave(wave, max_wait)
  end

  defp wait_for_wave(wave, max_wait) do
    deadline = System.monotonic_time(:second) + max_wait
    poll_wave(wave, deadline)
  end

  defp poll_wave(wave, deadline) do
    case GBrain.Fleet.Upgrades.wave_health(wave) do
      :ok ->
        info("    wave healthy")
        :ok

      {:still_starting, n} ->
        if System.monotonic_time(:second) >= deadline do
          info("    HALT — #{n} machines still :starting past max-wait")
          :halt
        else
          :timer.sleep(5_000)
          poll_wave(wave, deadline)
        end

      {:regressed, rows} ->
        info("    HALT — wave regressed:")

        Enum.each(rows, fn r ->
          info("      #{r.kind} ##{r.owner_id} machine ##{r.machine_id} → #{r.status}")
        end)

        :halt
    end
  end

  defp info(msg), do: IO.puts(msg)
end
