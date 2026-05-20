defmodule GBrain.Release do
  @moduledoc """
  Used for executing DB release tasks when run in production without Mix
  installed.
  """
  @app :gbrain

  def migrate do
    load_app()

    for repo <- repos() do
      {:ok, _, _} = Ecto.Migrator.with_repo(repo, &Ecto.Migrator.run(&1, :up, all: true))
    end
  end

  def rollback(repo, version) do
    load_app()
    {:ok, _, _} = Ecto.Migrator.with_repo(repo, &Ecto.Migrator.run(&1, :down, to: version))
  end

  @doc """
  Stamp inference attachment rows for harnesses that don't have them.
  Callable from a Mix-less release:

      /app/bin/gbrain eval 'GBrain.Release.backfill_attachments(apply: true)'

  See `GBrain.Inference.AttachmentsBackfill` for the rules.
  """
  def backfill_attachments(opts \\ []) do
    load_app()
    {:ok, _} = Application.ensure_all_started(@app)
    GBrain.Inference.AttachmentsBackfill.run(opts)
  end

  defp repos do
    Application.fetch_env!(@app, :ecto_repos)
  end

  defp load_app do
    # Many platforms require SSL when connecting to the database
    Application.ensure_all_started(:ssl)
    Application.ensure_loaded(@app)
  end
end
