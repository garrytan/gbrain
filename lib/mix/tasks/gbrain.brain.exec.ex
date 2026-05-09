defmodule Mix.Tasks.Gbrain.Brain.Exec do
  @moduledoc """
  Run a shell command inside a Memory's runtime container.

      BRAIN=3 mix gbrain.brain.exec gbrain stats
      BRAIN=3 mix gbrain.brain.exec gbrain doctor
      BRAIN=3 mix gbrain.brain.exec ls /data/.gbrain
      BRAIN=3 mix gbrain.brain.exec cat /data/.gbrain/config.json

  The args after the task name are passed verbatim to
  `MachineAdapter.exec/2` via `Memories.exec/2`. In dev this becomes
  `docker exec gbrain-gbrain-mN <cmd>`; in staging/prod a
  `fly machine exec` against the tenant app.

  Operator escape hatch — restricted to a small allowlist of mix
  tasks via `GBrainCredo.RestrictMemoriesExec`. New web/worker code
  should call MCP tools through `Memories.mcp_call/3` instead.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Run a command inside a Memory's runtime container"

  @impl Mix.Task
  def run(args) do
    if args == [] do
      Mix.raise("Pass a command, e.g. BRAIN=3 mix gbrain.brain.exec gbrain stats")
    end

    Mix.Task.run("app.start")

    memory_id = parse_id()

    case GBrain.Memories.get(memory_id) do
      nil ->
        Mix.raise("No memory with id #{memory_id}")

      memory ->
        case GBrain.Memories.exec(memory, args) do
          {:ok, output} ->
            IO.write(output)

          {:error, :no_machine} ->
            Mix.raise(
              "Memory ##{memory_id} has no machine — provision it first (`mix gbrain.brain.info`)."
            )

          {:error, reason} ->
            Mix.raise("exec failed: #{inspect(reason)}")
        end
    end
  end

  defp parse_id do
    case System.get_env("BRAIN") do
      nil ->
        Mix.raise("Pass BRAIN=<id> in the environment.")

      str ->
        case Integer.parse(str) do
          {n, ""} when n > 0 -> n
          _ -> Mix.raise("BRAIN must be a positive integer (got #{inspect(str)})")
        end
    end
  end
end
