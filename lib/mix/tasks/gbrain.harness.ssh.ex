defmodule Mix.Tasks.Gbrain.Harness.Ssh do
  @moduledoc """
  Open an SSH console on a tenant brain's Fly Machine.

      HARNESS=5 mix gbrain.harness.ssh staging
      HARNESS=5 GBRAIN_TARGET=staging mix gbrain.harness.ssh

      # v2 brain (issue #263 — three-user model): tenant runs the
      # supervised workload; platform is the mothership identity.
      HARNESS=5 mix gbrain.harness.ssh staging -- runuser -u tenant -- env HOME=/data/tenant openclaw gateway health
      HARNESS=5 mix gbrain.harness.ssh staging -- cat /data/platform/brain-metadata.json

      # v1 (legacy) brain: single `gbrain` user.
      HARNESS=5 mix gbrain.harness.ssh staging -- runuser -u gbrain -- env HOME=/data openclaw gateway health

  Drops you inside the brain's container. From here you can poke
  at the openclaw state, look at supervisord, or run the openclaw
  CLI. **Remember invariant #3** — runuser resets HOME, so debug
  commands need `runuser -u <user> -- env HOME=<dir> <cmd>` to see
  what the supervised gateway sees.

  With `--`, runs a one-shot command instead of an interactive
  shell.

  `FLY_ACCESS_TOKEN` is auto-sourced from `.envrc` if not already in
  the env.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "SSH into a tenant brain's Fly Machine"

  @impl Mix.Task
  def run(args) do
    {target_args, command_args} = split_at_dashdash(args)
    target = GBrain.Targets.CLI.resolve_target!(target_args)
    harness_id = parse_harness_id()
    app = GBrain.Targets.CLI.shared_app_name!(target)

    flyctl_args =
      ["ssh", "console", "-a", app] ++
        if command_args == [] do
          []
        else
          ["-C", Enum.join(command_args, " ")]
        end

    Mix.shell().info(
      IO.ANSI.faint() <>
        "[ssh] target=#{target} harness=#{harness_id} app=#{app}#{if command_args != [], do: " cmd=#{inspect(command_args)}", else: ""}" <>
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

  defp parse_harness_id do
    case System.get_env("HARNESS") do
      nil ->
        Mix.raise("Pass HARNESS=<id> in the environment.")

      str ->
        case Integer.parse(str) do
          {n, ""} when n > 0 -> n
          _ -> Mix.raise("HARNESS must be a positive integer (got #{inspect(str)})")
        end
    end
  end
end
