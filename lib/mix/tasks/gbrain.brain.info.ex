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
    print_section("Pairing", pairing_lines(machine))

    if machine && machine.external_id do
      print_health(memory)
    else
      Mix.shell().info(
        IO.ANSI.yellow() <> "\n(no container — skipping upstream probe)" <> IO.ANSI.reset()
      )
    end
  end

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

  defp pairing_lines(nil), do: [{"<no machine>", ""}]

  defp pairing_lines(%{internal_client_id: nil}),
    do: [{"paired", "no — provision pairing didn't complete"}]

  defp pairing_lines(%{internal_client_id: id}) do
    last4 = String.slice(id, -4..-1)
    [{"paired", "yes"}, {"client_id (last 4)", last4}]
  end

  defp print_health(memory) do
    case GBrain.Memories.base_url(memory) do
      {:ok, base} ->
        url = "#{base}/health"

        case Req.get(url: url, retry: false, receive_timeout: 3_000) do
          {:ok, %{status: 200, body: body}} ->
            print_section("Upstream /health", [{"url", url}, {"body", inspect(body)}])

          {:ok, %{status: status}} ->
            print_section("Upstream /health", [{"url", url}, {"status", status}])

          {:error, reason} ->
            print_section("Upstream /health", [{"url", url}, {"error", inspect(reason)}])
        end

      err ->
        print_section("Upstream /health", [{"base_url error", inspect(err)}])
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
