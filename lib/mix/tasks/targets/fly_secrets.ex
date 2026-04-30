defmodule Mix.Tasks.Targets.FlySecrets do
  @moduledoc """
  Push every Fly platform secret for a target in one shot.

      mix targets.fly_secrets staging
      GBRAIN_TARGET=staging mix targets.fly_secrets

  Reads `targets/<target>/secrets.env` (KEY=VALUE lines), prepends
  `GBRAIN_TARGET` + `GBRAIN_TARGET_KEY` (from
  `targets/<target>/credentials.key`), looks up the Fly app from
  `targets/<target>/fly.toml`, and pipes the lot to
  `fly secrets import --app <app>`.

  Workflow:

      cp targets/<target>/secrets.env.example targets/<target>/secrets.env
      $EDITOR targets/<target>/secrets.env       # fill in real values
      mix targets.fly_secrets <target>

  Idempotent — Fly upserts each key. Existing app secrets not named
  in the file are left alone.
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Push a target's Fly secrets via `fly secrets import`"

  @impl Mix.Task
  def run(args) do
    {opts, rest} = OptionParser.parse!(args, strict: [allow_write: :boolean])
    target = GBrain.Targets.CLI.resolve_target!(rest)

    GBrain.Targets.CLI.assert_writable!(target,
      op: "mix targets.fly_secrets (writes platform secrets)",
      allow_write: opts[:allow_write]
    )

    GBrain.Targets.CLI.fly_secrets(target)
  end
end
