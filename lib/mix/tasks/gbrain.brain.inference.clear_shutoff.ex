defmodule Mix.Tasks.Gbrain.Brain.Inference.ClearShutoff do
  @moduledoc """
  Re-enable inference for a brain that was shut off. The proxy will
  resume forwarding calls — subject to the consumer's monthly cap.

      BRAIN=3 mix gbrain.brain.inference.clear_shutoff
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Re-enable inference for a brain"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    id = Mix.Tasks.Gbrain.Inference.CLI.parse_id!("BRAIN")

    GBrain.Memories.get(id) || Mix.raise("No brain with id #{id}")

    case GBrain.Inference.clear_shutoff({:memory, id}) do
      :ok -> Mix.shell().info("brain ##{id}: inference re-enabled")
      {:error, :no_entitlement} -> Mix.raise("brain ##{id} has no entitlement row.")
    end
  end
end
