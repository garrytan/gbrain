defmodule Mix.Tasks.Gbrain.Runtime.Upgrade do
  @moduledoc """
  Recreate a brain's container against the current `gbrain-runtime:dev`
  image while preserving its volume — chat history, agent memory, and
  everything else on the volume survive.

      mix gbrain.runtime.upgrade HARNESS=3

  Run this after editing files under `docker/runtimes/openclaw/` and
  rebuilding with `mix gbrain.runtime.build`. The brain's machine row
  stays put; only the container is replaced.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Recreate brain container on current image, keep volume"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    harness_id = parse_harness_id()

    case GBrain.Harnesses.get(harness_id) do
      nil ->
        Mix.raise("No harness with id #{harness_id}")

      harness ->
        Mix.shell().info(
          IO.ANSI.bright() <>
            "Upgrading brain ##{harness.id} (#{harness.name})…" <>
            IO.ANSI.reset()
        )

        case GBrain.Harnesses.recreate_machine(harness) do
          {:ok, machine} ->
            Mix.shell().info(
              IO.ANSI.green() <>
                "  → Now on current image (external_id=#{machine.external_id})." <>
                IO.ANSI.reset()
            )

          {:error, reason} ->
            Mix.raise("Upgrade failed: #{inspect(reason)}")
        end
    end
  end

  defp parse_harness_id do
    case System.get_env("HARNESS") do
      nil ->
        Mix.raise("Pass HARNESS=<id>")

      str ->
        case Integer.parse(str) do
          {n, ""} -> n
          _ -> Mix.raise("BRAIN must be an integer (got #{inspect(str)})")
        end
    end
  end
end
