defmodule Mix.Tasks.Targets.Deploy do
  @moduledoc """
  Deploy a target's mothership Fly app.

      mix targets.deploy staging
      GBRAIN_TARGET=staging mix targets.deploy

  Thin wrapper around `flyctl deploy --config targets/<target>/fly.toml`
  so you can't accidentally deploy the wrong target by pasting the
  wrong `--config` path. Output streams live; exits non-zero on
  failure.

  Per docs/fly.md: one human runs the deploy and is on the hook for
  watching it boot. Migrations run as a Fly release_command.
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Deploy a target's mothership Fly app via `flyctl deploy`"

  @impl Mix.Task
  def run(args) do
    {opts, rest} = OptionParser.parse!(args, strict: [allow_write: :boolean])
    target = GBrain.Targets.CLI.resolve_target!(rest)

    GBrain.Targets.CLI.assert_writable!(target,
      op: "mix targets.deploy (rolls mothership code)",
      allow_write: opts[:allow_write]
    )

    GBrain.Targets.CLI.deploy(target)
  end
end
