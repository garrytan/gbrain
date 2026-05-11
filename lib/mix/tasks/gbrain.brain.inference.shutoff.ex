defmodule Mix.Tasks.Gbrain.Brain.Inference.Shutoff do
  @moduledoc """
  Immediately stop a brain from making inference calls. Sets
  `inference_shutoff_at`; the proxy returns 429 on every subsequent
  call regardless of cap state. Use when a brain is burning a shitload
  and you want to cut it off NOW.

      BRAIN=3 mix gbrain.brain.inference.shutoff --reason="runaway autopilot"

  Re-enable with `mix gbrain.brain.inference.clear_shutoff BRAIN=3`.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Stop a brain from making inference calls (kill switch)"

  @impl Mix.Task
  def run(args) do
    Mix.Task.run("app.start")

    id = Mix.Tasks.Gbrain.Inference.CLI.parse_id!("BRAIN")
    reason = Mix.Tasks.Gbrain.Inference.CLI.parse_string!(args, "--reason")

    GBrain.Memories.get(id) || Mix.raise("No brain with id #{id}")

    case GBrain.Inference.shutoff({:memory, id}, reason) do
      :ok ->
        Mix.shell().info("brain ##{id}: inference SHUTOFF (#{reason})")

      {:error, :no_entitlement} ->
        Mix.raise(
          "brain ##{id} has no entitlement row — shutoff cannot be enforced. Investigate before assuming this brain is contained."
        )
    end
  end
end
