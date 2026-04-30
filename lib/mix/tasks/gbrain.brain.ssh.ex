defmodule Mix.Tasks.Gbrain.Brain.Ssh do
  @moduledoc """
  Open an SSH console on a tenant brain's Fly Machine.

      BRAIN=5 mix gbrain.brain.ssh staging
      BRAIN=5 mix gbrain.brain.ssh staging -- runuser -u gbrain -- env HOME=/data openclaw gateway health
      BRAIN=5 GBRAIN_TARGET=staging mix gbrain.brain.ssh

  Drops you inside the brain's container. From here you can poke
  at `/data/.openclaw/`, look at supervisord state, or run the
  openclaw CLI as gbrain. **Remember invariant #3** — runuser
  resets HOME, so debug commands need `runuser -u gbrain -- env
  HOME=/data <cmd>` to see what the supervised gateway sees.

  With `--`, runs a one-shot command instead of an interactive
  shell.

  `FLY_ACCESS_TOKEN` is auto-sourced from `.env` if not already in
  the env.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "SSH into a tenant brain's Fly Machine"

  @impl Mix.Task
  def run(args) do
    {opts, rest} = OptionParser.parse!(args, strict: [allow_write: :boolean])
    {target_args, command_args} = split_at_dashdash(rest)
    target = GBrain.Targets.CLI.resolve_target!(target_args)

    GBrain.Targets.CLI.assert_writable!(target,
      op: "mix gbrain.brain.ssh (interactive shell)",
      allow_write: opts[:allow_write]
    )

    brain_id = parse_brain_id()
    app = GBrain.Targets.CLI.tenant_app_name!(target, brain_id)

    flyctl_args =
      ["ssh", "console", "-a", app] ++
        if command_args == [] do
          []
        else
          ["-C", Enum.join(command_args, " ")]
        end

    Mix.shell().info(
      IO.ANSI.faint() <>
        "[ssh] target=#{target} brain=#{brain_id} app=#{app}#{if command_args != [], do: " cmd=#{inspect(command_args)}", else: ""}" <>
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

  defp parse_brain_id do
    case System.get_env("BRAIN") do
      nil ->
        Mix.raise("Pass BRAIN=<id> in the environment.")

      str ->
        case Integer.parse(str) do
          {n, ""} when n > 0 -> n
          _ -> Mix.raise("BRAIN must be a positive integer (got #{inspect(str)})")
        end
    end
  end
end
