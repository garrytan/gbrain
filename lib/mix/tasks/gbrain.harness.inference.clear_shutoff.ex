defmodule Mix.Tasks.Gbrain.Harness.Inference.ClearShutoff do
  @moduledoc """
  Re-enable inference for a harness that was shut off.

      HARNESS=3 mix gbrain.harness.inference.clear_shutoff
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Re-enable inference for a harness"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    id = Mix.Tasks.Gbrain.Inference.CLI.parse_id!("HARNESS")

    GBrain.Harnesses.get(id) || Mix.raise("No harness with id #{id}")

    case GBrain.Inference.clear_shutoff({:harness, id}) do
      :ok -> Mix.shell().info("harness ##{id}: inference re-enabled")
      {:error, :no_entitlement} -> Mix.raise("harness ##{id} has no entitlement row.")
    end
  end
end
