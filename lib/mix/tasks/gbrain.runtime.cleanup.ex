defmodule Mix.Tasks.Gbrain.Runtime.Cleanup do
  @moduledoc """
  Find (and optionally remove) Docker resources the mothership owns
  but no longer has a live brain row for. Reads `app=gbrain`-labeled
  containers and volumes from Docker and diffs against the DB.

      mix gbrain.runtime.cleanup            # dry-run, prints orphans
      mix gbrain.runtime.cleanup --force    # actually removes them

  An "orphan" is any Docker resource carrying `app=gbrain` whose
  `gbrain.harness_id` label points at:

    * a brain row that no longer exists, or
    * a brain whose machine row is in a destroyed/missing state.

  Resources without the label are ignored entirely — we never touch
  containers we didn't create. Resources with the label but no
  harness_id are listed but not auto-removed (manual review).

  Dev-only. The Fly adapter doesn't use this task; orphan Fly machines
  are surfaced through Fly's own console.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Find/remove orphan Docker resources tagged app=gbrain"

  @switches [force: :boolean]

  @impl Mix.Task
  def run(args) do
    {opts, _} = OptionParser.parse!(args, strict: @switches)

    case System.find_executable("docker") do
      nil ->
        Mix.shell().info(
          IO.ANSI.yellow() <>
            "[runtime.cleanup] docker not on PATH — nothing to do" <>
            IO.ANSI.reset()
        )

      _ ->
        Mix.Task.run("app.start")
        orphan_containers = orphans(:containers)
        orphan_volumes = orphans(:volumes)

        report(orphan_containers, "container")
        report(orphan_volumes, "volume")

        cond do
          orphan_containers == [] and orphan_volumes == [] ->
            Mix.shell().info(IO.ANSI.green() <> "Nothing to clean up." <> IO.ANSI.reset())

          opts[:force] ->
            Enum.each(orphan_containers, &docker(["rm", "-f", &1.name]))
            Enum.each(orphan_volumes, &docker(["volume", "rm", "-f", &1.name]))
            Mix.shell().info(IO.ANSI.green() <> "Removed orphans above." <> IO.ANSI.reset())

          true ->
            Mix.shell().info(
              "\nDry-run only. Re-run with " <>
                IO.ANSI.bright() <> "--force" <> IO.ANSI.reset() <> " to remove them."
            )
        end
    end
  end

  # ── Diff Docker against the DB ──────────────────────────────────

  defp orphans(:containers) do
    docker_resources("ps", ["-a"])
    |> Enum.filter(&orphan?/1)
  end

  defp orphans(:volumes) do
    docker_resources("volume", [])
    |> Enum.filter(&orphan?/1)
  end

  defp orphan?(%{harness_id: nil}), do: false

  defp orphan?(%{harness_id: id}) when is_integer(id) do
    case GBrain.Harnesses.get(id) do
      nil ->
        true

      harness ->
        case GBrain.Harnesses.current_machine(harness) do
          nil -> true
          %{status: status} when status in [:destroyed] -> true
          _ -> false
        end
    end
  end

  # ── Docker query helpers ────────────────────────────────────────

  defp docker_resources("ps", flags) do
    {out, 0} =
      System.cmd(
        "docker",
        ["ps"] ++
          flags ++
          [
            "--filter",
            "label=app=gbrain",
            "--format",
            "{{.Names}}|{{.Status}}|{{.Label \"gbrain.harness_id\"}}"
          ],
        stderr_to_stdout: true
      )

    parse_lines(out, fn [name, status, harness_id] ->
      %{kind: :container, name: name, status: status, harness_id: parse_int(harness_id)}
    end)
  end

  defp docker_resources("volume", _flags) do
    {out, 0} =
      System.cmd(
        "docker",
        [
          "volume",
          "ls",
          "--filter",
          "label=app=gbrain",
          "--format",
          "{{.Name}}|active|{{.Label \"gbrain.harness_id\"}}"
        ],
        stderr_to_stdout: true
      )

    parse_lines(out, fn [name, status, harness_id] ->
      %{kind: :volume, name: name, status: status, harness_id: parse_int(harness_id)}
    end)
  end

  defp parse_lines(output, build) do
    output
    |> String.split("\n", trim: true)
    |> Enum.map(&String.split(&1, "|"))
    |> Enum.filter(&(length(&1) == 3))
    |> Enum.map(build)
  end

  defp parse_int(""), do: nil

  defp parse_int(s) when is_binary(s) do
    case Integer.parse(s) do
      {n, ""} -> n
      _ -> nil
    end
  end

  defp parse_int(_), do: nil

  defp docker(args) do
    case System.cmd("docker", args, stderr_to_stdout: true) do
      {_, 0} -> :ok
      {out, _} -> Mix.shell().error("docker #{Enum.join(args, " ")} failed: #{out}")
    end
  end

  defp report([], _kind), do: :ok

  defp report(orphans, kind) do
    Mix.shell().info(IO.ANSI.yellow() <> "Orphan #{kind}s:" <> IO.ANSI.reset())

    Enum.each(orphans, fn %{name: name, status: status, harness_id: id} ->
      Mix.shell().info("  • #{name}\t(harness_id=#{id || "?"}, status=#{status})")
    end)
  end
end
