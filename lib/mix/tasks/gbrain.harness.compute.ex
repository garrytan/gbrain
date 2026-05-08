defmodule Mix.Tasks.Gbrain.Harness.Compute do
  @moduledoc """
  Print the compute-layer health of a brain — what the runtime
  platform thinks about its machine, separate from agent presence.

      HARNESS=3 mix gbrain.harness.compute

  This is the first thing to run when a brain looks degraded and you
  don't yet know which layer is broken. The output names the layer in
  the diagnosis sentence; from there `mix gbrain.harness.netcheck` (path
  between mothership and brain) or `mix gbrain.harness.info` (gateway
  health from inside the container) drill in further.

  Output sections:

    * **State** — adapter-neutral state atom, restart count, image
      ref. The image_ref tells you whether the brain is running the
      runtime image you expect (versus a stale tag).
    * **Recent events** — most recent events from the platform (Fly's
      events array on Fly; synthesized start/exit transitions on
      Docker). Newest first.
    * **Diagnosis** — one-line plain-English read of the tag.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Print compute-layer health for a brain"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    harness_id = parse_harness_id()
    harness = GBrain.Harnesses.get(harness_id) || Mix.raise("No harness with id #{harness_id}")
    harness = GBrain.Harnesses.with_runtime(harness)

    health = GBrain.Harnesses.compute_health(harness)

    print_state(health)
    print_events(health)
    print_diagnosis(health)
  end

  defp print_state({tag, details}) do
    section("State")

    rows =
      [
        {"tag", inspect(tag)},
        {"restart_count", Map.get(details, :restart_count, "—")},
        {"image_ref", Map.get(details, :image_ref) || "(unset)"}
      ] ++ tag_specific_rows(tag, details)

    print_kvs(rows)
  end

  defp print_state(other) do
    section("State")
    print_kvs([{"raw", inspect(other)}])
  end

  defp tag_specific_rows(:crash_looping, details) do
    [
      {"cap_reached", inspect(Map.get(details, :cap_reached, false))},
      {"exit_code", Map.get(details, :exit_code) || "—"},
      {"oom_killed", inspect(Map.get(details, :oom_killed, false))}
    ]
  end

  defp tag_specific_rows(:stopped, details) do
    [{"since", format_dt(Map.get(details, :since))}]
  end

  defp tag_specific_rows(:missing, details) do
    [{"reason", inspect(Map.get(details, :reason, :unknown))}]
  end

  defp tag_specific_rows(_, _), do: []

  defp print_events({_tag, %{events: events}}) when is_list(events) and events != [] do
    section("Recent events")

    Enum.each(events, fn ev ->
      ts = format_dt(ev[:timestamp])
      type = ev[:type] || "?"
      bits = [ts, pad(type, 8)]

      bits =
        case ev[:exit_code] do
          nil -> bits
          code -> bits ++ ["exit_code=#{code}"]
        end

      bits = if ev[:oom_killed], do: bits ++ ["oom"], else: bits

      IO.puts("  " <> Enum.join(bits, "  "))
    end)
  end

  defp print_events(_), do: :ok

  defp print_diagnosis(health) do
    section("Diagnosis")
    IO.puts("  " <> GBrain.Harnesses.diagnose_compute_health(health))
  end

  defp section(title) do
    IO.puts(
      "\n" <>
        IO.ANSI.bright() <>
        "── #{title} " <> String.duplicate("─", max(0, 60 - byte_size(title))) <> IO.ANSI.reset()
    )
  end

  defp print_kvs(kvs) do
    width =
      kvs
      |> Enum.map(fn {k, _} -> byte_size(to_string(k)) end)
      |> Enum.max(fn -> 0 end)

    Enum.each(kvs, fn {k, v} ->
      key = String.pad_trailing(to_string(k), width)
      IO.puts("  #{IO.ANSI.faint()}#{key}#{IO.ANSI.reset()}  #{v}")
    end)
  end

  defp format_dt(nil), do: "(none)"
  defp format_dt(%DateTime{} = dt), do: DateTime.to_iso8601(dt)
  defp format_dt(other), do: inspect(other)

  defp pad(s, n), do: String.pad_trailing(to_string(s), n)

  defp parse_harness_id do
    case System.get_env("HARNESS") do
      nil ->
        Mix.raise("Pass HARNESS=<id> in the environment.")

      str ->
        case Integer.parse(str) do
          {n, ""} when n > 0 -> n
          _ -> Mix.raise("BRAIN must be a positive integer (got #{inspect(str)})")
        end
    end
  end
end
