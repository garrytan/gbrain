defmodule Mix.Tasks.Gbrain.Harness.Info do
  @moduledoc """
  Print a one-shot summary of a brain's runtime state — what the
  Host knows + what the gateway knows.

      HARNESS=3 mix gbrain.harness.info

  Output sections:

    * **Brain** — id, name, org, agent type
    * **Machine** — adapter, lifecycle status, external id, endpoint,
      last_agent_at + last_agent_status (the cached presence row)
    * **Derived status** — what `Harnesses.derive_status/1` returns,
      i.e. the truthful pill the UI should be showing
    * **Gateway** — `openclaw gateway health` from inside the container
    * **Tasks** — `openclaw tasks list` (most recent few)
    * **Active sessions** — `openclaw sessions --active 30`

  Useful when a chat hangs and you want one command that tells you
  whether the failure is on the Host side (LiveView, WS, presence)
  or the brain side (gateway, agent, model provider).
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Print a brain's host + gateway state side by side"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    harness_id = parse_harness_id()
    harness = GBrain.Harnesses.get(harness_id) || Mix.raise("No harness with id #{harness_id}")
    harness = GBrain.Harnesses.with_runtime(harness)

    print_section("Brain", [
      {"id", harness.id},
      {"name", harness.name},
      {"org_id", harness.org_id},
      {"agent", harness.agent}
    ])

    machine = harness.machine

    print_section("Machine", machine_lines(machine))

    health = GBrain.Harnesses.compute_health(harness)
    print_section("Compute", compute_lines(health))

    print_section("Timeline", timeline_lines(harness))

    print_section("Derived status", [
      {"status", inspect(GBrain.Harnesses.derive_status(harness))}
    ])

    if machine && machine.external_id do
      run_remote(harness, "Gateway health", ["openclaw", "gateway", "health"])
      run_remote(harness, "Tasks", ["openclaw", "tasks", "list"], lines: 8)
      run_remote(harness, "Active sessions (30 min)", ["openclaw", "sessions", "--active", "30"])
    else
      IO.puts(
        IO.ANSI.yellow() <> "\n(no container — skipping gateway introspection)" <> IO.ANSI.reset()
      )
    end
  end

  defp compute_lines({tag, details}) do
    base = [
      {"tag", inspect(tag)},
      {"diagnosis", GBrain.Harnesses.diagnose_compute_health({tag, details})}
    ]

    case details do
      %{restart_count: rc} -> base ++ [{"restart_count", rc}]
      _ -> base
    end ++ extra_compute_lines(tag, details)
  end

  defp extra_compute_lines(:crash_looping, %{cap_reached: cap, exit_code: code}) do
    [
      {"cap_reached", inspect(cap)},
      {"exit_code", code || "—"}
    ]
  end

  defp extra_compute_lines(:missing, %{reason: reason}), do: [{"reason", inspect(reason)}]
  defp extra_compute_lines(_, _), do: []

  defp timeline_lines(harness) do
    case GBrain.Harnesses.Lifecycle.timeline(harness, limit: 8) do
      [] ->
        [{"(none)", "—"}]

      transitions ->
        transitions
        |> Enum.map(fn t ->
          arrow = "#{t.from_status || "∅"} → #{t.to_status}"
          when_str = DateTime.to_iso8601(t.occurred_at)
          who = "[" <> t.source <> "]"
          why = if t.reason, do: " — " <> t.reason, else: ""
          {when_str, who <> " " <> arrow <> why}
        end)
    end
  end

  defp machine_lines(nil), do: [{"(no machine row)", "—"}]

  defp machine_lines(m) do
    [
      {"adapter", m.adapter},
      {"status", m.status},
      {"external_id", m.external_id || "(unset)"},
      {"endpoint_url", m.endpoint_url || "(unset)"},
      {"last_agent_at", format_datetime(m.last_agent_at)},
      {"last_agent_status", m.last_agent_status || "(never)"},
      {"last_agent_latency_ms", m.last_agent_latency_ms || "—"},
      {"consecutive_failures", m.consecutive_failures}
    ]
  end

  defp format_datetime(nil), do: "(never)"
  defp format_datetime(%DateTime{} = dt), do: DateTime.to_iso8601(dt)

  defp print_section(title, kvs) do
    IO.puts(
      "\n" <>
        IO.ANSI.bright() <>
        "── #{title} " <> String.duplicate("─", max(0, 60 - byte_size(title))) <> IO.ANSI.reset()
    )

    width =
      kvs
      |> Enum.map(fn {k, _} -> byte_size(to_string(k)) end)
      |> Enum.max(fn -> 0 end)

    Enum.each(kvs, fn {k, v} ->
      key = String.pad_trailing(to_string(k), width)
      IO.puts("  #{IO.ANSI.faint()}#{key}#{IO.ANSI.reset()}  #{v}")
    end)
  end

  defp run_remote(harness, title, cmd, opts \\ []) do
    IO.puts(
      "\n" <>
        IO.ANSI.bright() <>
        "── #{title} " <> String.duplicate("─", max(0, 60 - byte_size(title))) <> IO.ANSI.reset()
    )

    case GBrain.Harnesses.exec(harness, cmd) do
      {:ok, output} ->
        output
        |> String.trim()
        |> truncate_lines(opts[:lines])
        |> indent("  ")
        |> IO.puts()

      {:error, reason} ->
        IO.puts("  #{IO.ANSI.red()}error: #{inspect(reason)}#{IO.ANSI.reset()}")
    end
  end

  defp truncate_lines(text, nil), do: text

  defp truncate_lines(text, n) when is_integer(n) do
    case String.split(text, "\n") do
      lines when length(lines) <= n ->
        text

      lines ->
        Enum.take(lines, n) |> Enum.join("\n") |> Kernel.<>("\n  … (#{length(lines) - n} more)")
    end
  end

  defp indent(text, prefix),
    do: text |> String.split("\n") |> Enum.map_join("\n", &(prefix <> &1))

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
