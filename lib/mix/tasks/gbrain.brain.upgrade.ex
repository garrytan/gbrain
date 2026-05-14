defmodule Mix.Tasks.Gbrain.Brain.Upgrade do
  @moduledoc """
  Recreate a brain's (Memory's) container against the current
  `gbrain-runtime-gbrain` image pinned in `priv/plans/brain-starter/plan.md`
  while preserving its volume — Postgres data, pages, the OAuth
  client_credentials pairing, and everything else on the volume survive.

      mix gbrain.brain.upgrade BRAIN=2

  Run this after editing `docker/runtimes/gbrain/*` and bumping the
  plan's `docker.image:` sha. The brain's machine row stays put; only
  the container is replaced.

  Twin of `mix gbrain.runtime.upgrade HARNESS=<id>` for the harness side.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Recreate brain container on current image, keep volume"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    brain_id = parse_brain_id()

    case GBrain.Memories.get(brain_id) do
      nil ->
        Mix.raise("No brain with id #{brain_id}")

      memory ->
        Mix.shell().info(
          IO.ANSI.bright() <>
            "Upgrading brain ##{memory.id} (#{memory.name})…" <>
            IO.ANSI.reset()
        )

        case GBrain.Memories.recreate_machine(memory) do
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

  defp parse_brain_id do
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
