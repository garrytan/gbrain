defmodule Mix.Tasks.Gbrain.Runtime.Entrypoint.Gen do
  @moduledoc """
  Regenerate the openclaw runtime entrypoint's MOTHERSHIP_STOMP block.

      mix gbrain.runtime.entrypoint.gen           # write the file in place
      mix gbrain.runtime.entrypoint.gen --check   # exit 1 if it would change

  Reads `docker/runtimes/openclaw/entrypoint.sh`, finds the block between
  `# BEGIN MOTHERSHIP_STOMP` and `# END MOTHERSHIP_STOMP`, and replaces
  it with the bash snippet generated from
  `GBrain.Harnesses.OpenClaw.Config.MothershipFields`. Run this after
  editing the module so the entrypoint stays in sync with the truth.

  CI runs `--check` to enforce that the entrypoint matches the
  generator — without it, an Elixir edit could silently drift from
  the script that actually ships in the runtime image.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  alias GBrain.Harnesses.OpenClaw.Config.MothershipFields

  @shortdoc "Regenerate openclaw entrypoint MOTHERSHIP_STOMP block from MothershipFields"

  @entrypoint_path "docker/runtimes/openclaw/entrypoint.sh"

  @impl Mix.Task
  def run(args) do
    {opts, _, _} = OptionParser.parse(args, strict: [check: :boolean])
    check? = Keyword.get(opts, :check, false)

    current = File.read!(@entrypoint_path)
    rendered = MothershipFields.render_entrypoint(current)

    cond do
      rendered == current ->
        Mix.shell().info("[gbrain.runtime.entrypoint.gen] up to date — no changes")

      check? ->
        Mix.raise("""
        [gbrain.runtime.entrypoint.gen --check] drift detected!

        The MOTHERSHIP_STOMP block in #{@entrypoint_path} does not match
        what GBrain.Harnesses.OpenClaw.Config.MothershipFields would
        generate. Run:

            mix gbrain.runtime.entrypoint.gen

        to regenerate, then commit the change.
        """)

      true ->
        File.write!(@entrypoint_path, rendered)
        Mix.shell().info("[gbrain.runtime.entrypoint.gen] regenerated #{@entrypoint_path}")
    end
  end
end
