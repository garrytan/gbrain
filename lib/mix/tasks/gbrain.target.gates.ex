defmodule Mix.Tasks.Gbrain.Target.Gates do
  @moduledoc """
  Print the active gates for a target.

      mix gbrain.target.gates staging
      mix gbrain.target.gates production
      GBRAIN_TARGET=production mix gbrain.target.gates

  Reads `targets/<target>/manifest.exs` and prints the validated
  gates list. Honors the `GBRAIN_GATES` env override:

      GBRAIN_GATES=waitlist mix gbrain.target.gates staging

  Read-only — inspects the running mothership over Fly's API.

  This is the "what mode is the site in?" command. Run it before
  flipping a manifest, after flipping a manifest, and any time you're
  uncertain which posture a target is currently deployed under.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Print active gates for a target"

  @impl Mix.Task
  def run(args) do
    target = GBrain.Targets.CLI.resolve_target!(args)
    warn_if_target_dir_missing(target)
    manifest = GBrain.Target.Manifest.load!(target)

    Mix.shell().info("""
    target: #{target}
    gates:  #{format_gates(manifest.gates)}
    waitlist auto-approve: #{format_patterns(manifest.waitlist_auto_approve)}
    """)
  end

  defp warn_if_target_dir_missing(target) do
    dir = Path.join("targets", target)

    unless File.dir?(dir) do
      Mix.shell().info(
        IO.ANSI.yellow() <>
          "[gates] no targets/#{target}/ directory — reporting empty gates" <>
          IO.ANSI.reset()
      )
    end
  end

  defp format_gates([]), do: "(none)"
  defp format_gates(gates), do: Enum.map_join(gates, ", ", &inspect/1)

  defp format_patterns([]), do: "(none)"
  defp format_patterns(patterns), do: Enum.join(patterns, ", ")
end
