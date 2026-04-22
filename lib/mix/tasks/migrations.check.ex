defmodule Mix.Tasks.Migrations.Check do
  @moduledoc """
  Verify migrations are reversible — or explicitly marked irreversible.

      mix migrations.check

  Applies every migration, then attempts to roll each one back in LIFO
  order. Failure modes:

    - `down/0` works cleanly              → pass, continue
    - `down/0` raises `Ecto.MigrationError` → pass, stop
      (the author deliberately marked this migration one-way — e.g.
      "irreversible: dropped column, original data unrecoverable")
    - `down/0` raises anything else       → fail
      (syntax error, wrong column name, missing constraint, …)

  Intended for CI. Run against a scratch database — the task assumes
  the repo is empty (no leftover rows) and will blow up otherwise.
  Locally: `MIX_ENV=test mix ecto.drop && mix ecto.create && mix migrations.check`.

  ## Declaring a migration irreversible

  Replace `def change` with `def up/down` and raise from `down/0`:

      def down do
        raise Ecto.MigrationError,
          message: "irreversible: dropped columns, data unrecoverable"
      end

  The convention is honesty — if the forward migration destroys data,
  the down-migration should say so out loud rather than silently
  restoring empty columns.
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GStack]

  @shortdoc "Check that migrations are reversible (or deliberately marked irreversible)"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")
    repo = GStack.Repo

    Mix.shell().info("migrations.check: applying all migrations")
    {:ok, _, _} = Ecto.Migrator.with_repo(repo, &Ecto.Migrator.run(&1, :up, all: true))

    Mix.shell().info("migrations.check: rolling back all migrations")

    try do
      {:ok, _, _} = Ecto.Migrator.with_repo(repo, &Ecto.Migrator.run(&1, :down, all: true))
      Mix.shell().info("migrations.check: all migrations reversible ✓")
    rescue
      e in Ecto.MigrationError ->
        Mix.shell().info(
          "migrations.check: halted at deliberately irreversible migration — #{Exception.message(e)} ✓"
        )
    end
  end
end
