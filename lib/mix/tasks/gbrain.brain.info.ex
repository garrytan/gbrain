defmodule Mix.Tasks.Gbrain.Brain.Info do
  @moduledoc """
  Print a one-shot summary of a Memory's state — what the mothership
  knows + what the upstream gbrain reports.

      BRAIN=3 mix gbrain.brain.info

  Output sections:

    * **Memory** — id, name, org, runtime
    * **Machine** — adapter, lifecycle status, external_id
    * **Pairing** — whether internal_client_id is set + last 4 chars
    * **Upstream health** — GET /health on the container's MCP server
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Print a Memory's host + upstream state side by side"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    memory_id = parse_id()

    memory =
      GBrain.Memories.get(memory_id) ||
        Mix.raise("No memory with id #{memory_id}")

    memory = GBrain.Memories.with_runtime(memory)

    print_section("Memory", [
      {"id", memory.id},
      {"name", memory.name},
      {"org_id", memory.org_id},
      {"runtime", memory.runtime}
    ])

    machine = memory.machine

    print_section("Machine", machine_lines(machine))
    print_section("Pairing", pairing_lines(memory))
    print_section("Health", health_lines(machine))

    if machine && machine.external_id do
      print_health(memory)
    else
      Mix.shell().info(
        IO.ANSI.yellow() <> "\n(no container — skipping upstream probe)" <> IO.ANSI.reset()
      )
    end

    if machine, do: print_transitions(machine)
  end

  defp print_transitions(machine) do
    import Ecto.Query

    rows =
      from(t in "machine_health_transitions",
        where: t.machine_id == ^machine.id,
        order_by: [desc: t.at],
        limit: 10,
        select: %{
          at: t.at,
          from: t.from_status,
          to: t.to_status,
          reason: t.reason,
          payload: t.payload
        }
      )
      |> GBrain.Repo.all()

    Mix.shell().info(
      "\n" <> IO.ANSI.bright() <> "Recent transitions (newest first)" <> IO.ANSI.reset()
    )

    if rows == [] do
      Mix.shell().info("  (none)")
    else
      Enum.each(rows, fn r ->
        Mix.shell().info(
          "  #{Calendar.strftime(r.at, "%H:%M:%S")}  #{String.pad_trailing(r.from || "(nil)", 12)} → #{String.pad_trailing(r.to || "(nil)", 12)}  #{r.reason || ""}  #{inspect(r.payload)}"
        )
      end)
    end
  end

  defp health_lines(nil), do: [{"<no machine>", ""}]

  defp health_lines(machine) do
    case GBrain.Memories.get_health(machine) do
      nil ->
        [{"status", "(no probe yet)"}]

      h ->
        [
          {"status", h.status},
          {"reason", h.reason || "(none)"},
          {"layer", h.layer || "(none)"},
          {"consecutive_failures", h.consecutive_failures},
          {"last_probed_at", h.last_probed_at && fmt_age(h.last_probed_at)},
          {"L1 (machine_health)", h.last_l1 || "(unknown)"},
          {"L2 (app_health)", h.last_l2 || "(unknown)"}
        ]
    end
  end

  defp fmt_age(%DateTime{} = t) do
    seconds = DateTime.diff(DateTime.utc_now(), t)

    cond do
      seconds < 60 -> "#{seconds}s ago"
      seconds < 3600 -> "#{div(seconds, 60)}m ago"
      true -> "#{div(seconds, 3600)}h ago"
    end
  end

  defp fmt_age(_), do: "(unknown)"

  defp machine_lines(nil), do: [{"<no machine>", ""}]

  defp machine_lines(m) do
    [
      {"id", m.id},
      {"adapter", m.adapter},
      {"status", m.status},
      {"external_id", m.external_id || "(none)"},
      {"last_healthy_at", m.last_healthy_at}
    ]
  end

  defp pairing_lines(nil), do: [{"<no memory>", ""}]

  defp pairing_lines(%GBrain.Memories.Memory{internal_client_id: nil}),
    do: [{"paired", "no — provision pairing didn't complete"}]

  defp pairing_lines(%GBrain.Memories.Memory{internal_client_id: id}) do
    last4 = String.slice(id, -4..-1)
    [{"paired", "yes"}, {"client_id (last 4)", last4}]
  end

  defp print_health(memory) do
    case GBrain.Memories.current_machine(memory) do
      nil ->
        print_section("Upstream /health", [{"error", "no machine attached"}])

      machine ->
        case GBrain.Machines.http_get(machine, 18_789, "/health",
               retry: false,
               receive_timeout: 3_000
             ) do
          {:ok, %{status: 200, body: body}} ->
            print_section("Upstream /health", [{"body", inspect(body)}])

          {:ok, %{status: status}} ->
            print_section("Upstream /health", [{"status", status}])

          {:error, reason} ->
            print_section("Upstream /health", [{"error", inspect(reason)}])
        end
    end
  end

  defp print_section(title, lines) do
    Mix.shell().info("\n" <> IO.ANSI.bright() <> title <> IO.ANSI.reset())

    Enum.each(lines, fn {k, v} ->
      Mix.shell().info("  #{String.pad_trailing(to_string(k), 22)} #{v}")
    end)
  end

  defp parse_id do
    case System.get_env("BRAIN") do
      nil ->
        Mix.raise("Pass BRAIN=<id>")

      str ->
        case Integer.parse(str) do
          {n, ""} -> n
          _ -> Mix.raise("BRAIN must be an integer (got #{inspect(str)})")
        end
    end
  end
end
