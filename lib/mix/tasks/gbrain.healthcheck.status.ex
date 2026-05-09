defmodule Mix.Tasks.Gbrain.Healthcheck.Status do
  @moduledoc """
  Print the `HealthMonitor` reaper's liveness + last-tick summary.
  Operators run this to answer "is the monitor probing the fleet, or
  is it dead?"

      mix gbrain.healthcheck.status

  Prints:

      Reaper status         alive, fresh
      last_tick_at          4s ago
      last_tick_duration_ms 180
      machines_probed       12
      tick_interval_ms      30000
      stale_threshold_s     90

  If the reaper hasn't ticked in `stale_threshold_s` seconds, this
  task prints a loud `STALE` warning — that's the system telling on
  itself. See `docs/healthcheck.md` for the wider model.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Print HealthMonitor liveness + last-tick summary"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    try do
      summary = GBrain.HealthMonitor.status()
      print_summary(summary)
    catch
      :exit, _ ->
        Mix.shell().info(
          IO.ANSI.red() <>
            "Reaper not running. Check application supervisor (lib/gbrain/application.ex)." <>
            IO.ANSI.reset()
        )
    end
  end

  defp print_summary(%{alive: alive, fresh: fresh} = s) do
    badge =
      cond do
        alive and fresh -> IO.ANSI.green() <> "alive, fresh" <> IO.ANSI.reset()
        alive and not fresh -> IO.ANSI.red() <> "STALE — last tick > 90s ago" <> IO.ANSI.reset()
        true -> IO.ANSI.red() <> "down" <> IO.ANSI.reset()
      end

    Mix.shell().info(IO.ANSI.bright() <> "\nHealthMonitor" <> IO.ANSI.reset())
    pad("status", badge)
    pad("last_tick_at", fmt_age(s.last_tick_at))
    pad("last_tick_duration_ms", s.last_tick_duration_ms || "(none)")
    pad("machines_probed", s.last_tick_count)
    pad("tick_interval_ms", s.tick_interval_ms)
    pad("stale_threshold_s", s.stale_threshold_s)
  end

  defp pad(k, v) do
    Mix.shell().info("  #{String.pad_trailing(to_string(k), 24)} #{v}")
  end

  defp fmt_age(nil), do: "(never — monitor hasn't ticked yet)"

  defp fmt_age(%DateTime{} = t) do
    seconds = DateTime.diff(DateTime.utc_now(), t)

    cond do
      seconds < 60 -> "#{seconds}s ago"
      seconds < 3600 -> "#{div(seconds, 60)}m ago"
      true -> "#{div(seconds, 3600)}h ago"
    end
  end
end
