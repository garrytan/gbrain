defmodule Mix.Tasks.Gbrain.Harness.Inference.Shutoff do
  @moduledoc """
  Immediately stop a harness from making inference calls.

      HARNESS=3 mix gbrain.harness.inference.shutoff --reason="runaway"
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Stop a harness from making inference calls (kill switch)"

  @impl Mix.Task
  def run(args) do
    Mix.Task.run("app.start")

    id = Mix.Tasks.Gbrain.Inference.CLI.parse_id!("HARNESS")
    reason = Mix.Tasks.Gbrain.Inference.CLI.parse_string!(args, "--reason")

    GBrain.Harnesses.get(id) || Mix.raise("No harness with id #{id}")

    case GBrain.Inference.shutoff({:harness, id}, reason) do
      :ok ->
        Mix.shell().info("harness ##{id}: inference SHUTOFF (#{reason})")

      {:error, :no_entitlement} ->
        Mix.raise(
          "harness ##{id} has no entitlement row — shutoff cannot be enforced. Investigate before assuming this harness is contained."
        )
    end
  end
end
