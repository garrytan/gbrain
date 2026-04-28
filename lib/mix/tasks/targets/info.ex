defmodule Mix.Tasks.Targets.Info do
  @moduledoc """
  Show paths and presence for a deploy target.

      mix targets.info staging
      GBRAIN_TARGET=staging mix targets.info
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Show paths/presence for a deploy target"

  @impl Mix.Task
  def run(args) do
    target = GBrain.Targets.CLI.resolve_target!(args)
    GBrain.Targets.CLI.info(target)
  end
end
