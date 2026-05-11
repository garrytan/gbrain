defmodule Mix.Tasks.Gbrain.Brain.Inference.Usage do
  @moduledoc """
  Show inference usage for one brain over a recent window.

      BRAIN=3 mix gbrain.brain.inference.usage
      BRAIN=3 mix gbrain.brain.inference.usage --since=24h
      BRAIN=3 mix gbrain.brain.inference.usage --since=7d

  Default window is "this month so far" (since the 1st at 00:00 UTC).
  Output: call count, raw token totals, computed dollar cost, and a
  per-model breakdown.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Show inference usage for a brain"

  @impl Mix.Task
  def run(args) do
    Mix.Task.run("app.start")

    id = Mix.Tasks.Gbrain.Inference.CLI.parse_id!("BRAIN")
    since = Mix.Tasks.Gbrain.Inference.CLI.parse_since(args)

    GBrain.Memories.get(id) ||
      Mix.raise("No brain with id #{id}")

    summary = GBrain.Inference.Reports.summary({:memory, id}, since)
    Mix.Tasks.Gbrain.Inference.CLI.print_summary("brain", id, since, summary)
  end
end
