defmodule Mix.Tasks.Targets.Generate do
  @moduledoc """
  Mint a fresh master key and an empty encrypted file for a new
  deploy target. Refuses to overwrite if either already exists.

      mix targets.generate production

  After generating, populate the file with `mix targets.edit production`,
  then store the master key in your team's secret manager + as a
  `GBRAIN_TARGET_KEY` Fly secret on the target's app.
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Generate key + empty encrypted file for a new deploy target"

  @impl Mix.Task
  def run(args) do
    target = GBrain.Targets.CLI.resolve_target!(args)
    GBrain.Targets.CLI.generate(target)
  end
end
