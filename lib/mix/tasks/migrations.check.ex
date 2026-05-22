defmodule Mix.Tasks.Migrations.Check do
  @moduledoc """
  Verify migrations are reversible — or explicitly marked irreversible.

      MIX_ENV=test mix migrations.check
      mix migrations.check --force         # opt-in to running on dev

  Applies every migration, then attempts to roll each one back in LIFO
  order. Failure modes:

    - `down/0` works cleanly              → pass, continue
    - `down/0` raises `Ecto.MigrationError` → pass, stop
      (the author deliberately marked this migration one-way — e.g.
      "irreversible: dropped column, original data unrecoverable")
    - `down/0` raises anything else       → fail
      (syntax error, wrong column name, missing constraint, …)

  ## Why this refuses to run in :dev by default

  Rolling back migrations runs the auto-generated `drop table` for any
  `def change do create table(...)` block. If your dev DB has data in
  that table, **it's gone after this task runs.** The task is for CI,
  where the test DB is always empty.

  Pass `--force` to override (you'll be warned, then prompted). Or run
  in :test where the destruction is harmless:

      MIX_ENV=test mix ecto.drop && MIX_ENV=test mix ecto.create
      MIX_ENV=test mix migrations.check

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
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Check that migrations are reversible (or deliberately marked irreversible)"

  @switches [force: :boolean]

  @impl Mix.Task
  def run(args) do
    {opts, _} = OptionParser.parse!(args, strict: @switches)
    refuse_in_dev_unless_forced!(opts)

    # Just load the app, don't start it. Starting boots every child
    # in the supervision tree (Oban, etc.), and Oban 2.22+ refuses to
    # start when its schema isn't migrated — which is exactly the
    # state CI runs this task in (fresh DB, no migrations yet).
    # `Ecto.Migrator.with_repo/2` starts the repo on its own.
    Mix.Task.run("loadpaths")
    Application.load(:gbrain)
    repo = GBrain.Repo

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

  defp refuse_in_dev_unless_forced!(opts) do
    env = Mix.env()

    cond do
      env != :dev ->
        :ok

      opts[:force] ->
        Mix.shell().info([
          IO.ANSI.yellow(),
          "WARNING: migrations.check will roll back every migration on the :dev DB.\n",
          "         Any data in tables created by `def change` blocks will be DESTROYED.\n",
          IO.ANSI.reset()
        ])

        unless Mix.shell().yes?("Continue anyway?") do
          Mix.shell().error("aborted")
          exit({:shutdown, 1})
        end

      true ->
        Mix.shell().error("""
        migrations.check refuses to run in :dev — it would roll back every
        migration on your dev DB and destroy data in tables created by any
        `def change` block.

        Run it against the test DB instead:

            MIX_ENV=test mix migrations.check

        Or override with --force if you really mean it (you'll be prompted).
        """)

        exit({:shutdown, 1})
    end
  end
end
