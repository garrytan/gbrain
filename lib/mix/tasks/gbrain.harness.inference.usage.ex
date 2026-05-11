defmodule Mix.Tasks.Gbrain.Harness.Inference.Usage do
  @moduledoc """
  Show inference usage for one harness over a recent window.

      HARNESS=3 mix gbrain.harness.inference.usage
      HARNESS=3 mix gbrain.harness.inference.usage --since=24h

  Default window is "this month so far" (since the 1st at 00:00 UTC).
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Show inference usage for a harness"

  @impl Mix.Task
  def run(args) do
    Mix.Task.run("app.start")

    id = Mix.Tasks.Gbrain.Inference.CLI.parse_id!("HARNESS")
    since = Mix.Tasks.Gbrain.Inference.CLI.parse_since(args)

    GBrain.Harnesses.get(id) ||
      Mix.raise("No harness with id #{id}")

    summary = GBrain.Inference.Reports.summary({:harness, id}, since)
    Mix.Tasks.Gbrain.Inference.CLI.print_summary("harness", id, since, summary)
  end
end
