defmodule Mix.Tasks.Gbrain.Harness.Exec do
  @moduledoc """
  Run a shell command inside a brain's runtime container.

      HARNESS=3 mix gbrain.harness.exec openclaw gateway health
      HARNESS=3 mix gbrain.harness.exec openclaw tasks list
      HARNESS=3 mix gbrain.harness.exec openclaw agent --session-id brain-3 -m "hello"
      HARNESS=3 mix gbrain.harness.exec ls /data/.openclaw/agents/main/sessions

  The args after the task name are passed verbatim to
  `MachineAdapter.exec/2`. Adapter-agnostic: in dev this becomes
  `docker exec gbrain-bN <cmd>`, in staging/prod a `fly machine exec`
  (when implemented).

  This is the operator + AI debug entry point — when a chat is stuck
  or you want to see what the gateway thinks of the world, you don't
  need to remember the container name or volume layout. `HARNESS=N
  mix gbrain.harness.exec openclaw …` always lands in the right place.

  See also: `mix gbrain.harness.info` for a one-shot summary,
  `mix gbrain.harness.ask` for sending an agent turn.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Run a command inside a brain's runtime container"

  @impl Mix.Task
  def run(args) do
    if args == [] do
      Mix.raise(
        "Pass a command to run, e.g. HARNESS=3 mix gbrain.harness.exec openclaw gateway health"
      )
    end

    Mix.Task.run("app.start")

    harness_id = parse_harness_id()

    case GBrain.Harnesses.get(harness_id) do
      nil ->
        Mix.raise("No harness with id #{harness_id}")

      harness ->
        case GBrain.Harnesses.exec(harness, args) do
          {:ok, output} ->
            IO.write(output)

          {:error, :no_machine} ->
            Mix.raise(
              "Brain ##{harness_id} has no machine — provision it first (`mix gbrain.harness.info`)."
            )

          {:error, :no_external_id} ->
            Mix.raise(
              "Brain ##{harness_id} has a machine row but no provider id — provisioning may have aborted partway."
            )

          {:error, reason} ->
            Mix.raise("exec failed: #{inspect(reason)}")
        end
    end
  end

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
