defmodule Mix.Tasks.Gbrain.Target.Ssh do
  @moduledoc """
  Open an SSH console on a target's mothership Fly app.

      mix gbrain.target.ssh staging
      mix gbrain.target.ssh staging -- ls /app/bin
      GBRAIN_TARGET=staging mix gbrain.target.ssh

  Drops you inside the mothership container — same private network
  as every tenant brain in the org. From here `*.internal` DNS
  resolves: `curl http://gbrain-tenant-staging-5.internal:4111/health`,
  `bin/gbrain remote` for an IEx shell against the live BEAM, etc.

  With `--`, runs a single command in the container instead of an
  interactive shell:

      mix gbrain.target.ssh staging -- bin/gbrain rpc 'GBrain.Brains.list() |> length()'

  `FLY_ACCESS_TOKEN` is auto-sourced from `.env` if not already in
  the env.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "SSH into a target's mothership Fly app"

  @impl Mix.Task
  def run(args) do
    {opts, rest} = OptionParser.parse!(args, strict: [allow_write: :boolean])
    {target_args, command_args} = split_at_dashdash(rest)
    target = GBrain.Targets.CLI.resolve_target!(target_args)

    GBrain.Targets.CLI.assert_writable!(target,
      op: "mix gbrain.target.ssh (interactive shell)",
      allow_write: opts[:allow_write]
    )

    app = GBrain.Targets.CLI.mothership_app_name!(target)

    flyctl_args =
      ["ssh", "console", "-a", app] ++
        if command_args == [] do
          []
        else
          ["-C", Enum.join(command_args, " ")]
        end

    Mix.shell().info(
      IO.ANSI.faint() <>
        "[ssh] target=#{target} app=#{app}#{if command_args != [], do: " cmd=#{inspect(command_args)}", else: ""}" <>
        IO.ANSI.reset()
    )

    GBrain.Targets.CLI.flyctl!(flyctl_args, tunnel: true)
  end

  defp split_at_dashdash(args) do
    case Enum.split_while(args, &(&1 != "--")) do
      {before, []} -> {before, []}
      {before, ["--" | rest]} -> {before, rest}
    end
  end
end
