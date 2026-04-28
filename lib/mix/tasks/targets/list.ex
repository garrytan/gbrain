defmodule Mix.Tasks.Targets.List do
  @moduledoc """
  List every deploy target discovered under `targets/`.

      mix targets.list
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "List all deploy targets"

  @impl Mix.Task
  def run(_args), do: GBrain.Targets.CLI.list()
end
