defmodule Mix.Tasks.Gbrain.Schema.Audit do
  @moduledoc """
  Verify every Ecto schema field maps to a real DB column, and every
  DB column has a matching Ecto field.

      MIX_ENV=test mix gbrain.schema.audit

  This catches the drift class `priv/repo/structure.sql` can't see:

    * **Schema declares a field with no DB column.** Someone added
      `field :foo, :string` to a schema without writing a migration.
      Tests only catch this if some path actually selects/inserts
      `:foo`; an uncovered field rots silently until production.
    * **DB has a column with no Ecto field.** A drop migration was
      forgotten, or a manual `ALTER TABLE` happened on a target.
      Functionally harmless but signals real divergence between
      what the code thinks the model is and what's on disk.

  Embedded schemas (no `:source`) and virtual fields are skipped —
  by design they have no DB analog.

  ## When CI fails on this

  Either fix the schema (add the missing field, drop the orphan
  field), or add/edit a migration to reconcile the DB. Then re-run
  locally to confirm and `mix structure.refresh` to re-dump
  `priv/repo/structure.sql`.

  ## Allowlist

  A small set of "known orphan" columns is hardcoded in
  `@known_orphans` for tables managed by external libraries (Oban's
  job tables, Cloak vault). Don't extend this list without a
  comment justifying why the column lives outside our schemas.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Verify Ecto schemas + DB columns are in sync"

  # Columns we know exist in the DB but aren't declared on any of
  # our schemas — typically owned by a library that manages its own
  # tables. Each entry needs a one-line `why` so the next reader
  # understands why we don't model it.
  @known_orphans %{
    # Oban's job table — Oban owns these columns and the schema
    # ships in the oban dep, not in ours.
    "oban_jobs" => :all,
    # Oban Web's peers — same story.
    "oban_peers" => :all,
    # Ecto's schema_migrations bookkeeping table.
    "schema_migrations" => :all,
    # Intentionally schemaless append-only audit table for the
    # /dev/assume single-use redemption flow. Accessed via raw
    # `Repo.insert_all/3` with a string source in
    # `GBrain.Accounts.AssumeToken.redeem/1`; a schema would add
    # ceremony without paying for itself.
    "assume_token_redemptions" => :all
  }

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    schemas = find_schemas()

    issues =
      schemas
      |> Enum.flat_map(&verify_schema/1)
      |> Enum.concat(verify_orphan_tables(schemas))
      |> Enum.uniq()
      |> Enum.sort()

    if issues == [] do
      Mix.shell().info("[schema.audit] ✓ #{length(schemas)} schemas checked, no drift")
      :ok
    else
      Mix.shell().error("[schema.audit] ✗ found #{length(issues)} drift(s):\n")
      Enum.each(issues, fn issue -> Mix.shell().error("  - " <> issue) end)

      Mix.shell().error("""

      Fix by one of:
        * Add the missing field to the schema module
        * Add a migration that drops the orphan column
        * Add the missing column via a new migration
      Then run `mix structure.refresh` to re-dump priv/repo/structure.sql.
      """)

      Mix.raise("schema drift found")
    end
  end

  defp find_schemas do
    # Force-load every module in :gbrain so `:code.all_loaded` sees
    # them. Without this, modules that haven't been referenced yet
    # would be invisible to introspection.
    {:ok, modules} = :application.get_key(:gbrain, :modules)

    modules
    |> Enum.filter(&schema?/1)
    |> Enum.filter(&has_source?/1)
  end

  defp schema?(module) do
    Code.ensure_loaded?(module) and
      function_exported?(module, :__schema__, 1)
  end

  defp has_source?(module) do
    case module.__schema__(:source) do
      nil -> false
      "" -> false
      _ -> true
    end
  end

  defp verify_schema(schema) do
    table = schema.__schema__(:source)

    declared =
      schema.__schema__(:fields)
      |> MapSet.new()

    virtual = MapSet.new(schema.__schema__(:virtual_fields) || [])

    declared = MapSet.difference(declared, virtual)

    actual =
      table
      |> query_columns()
      |> MapSet.new()

    missing = MapSet.difference(declared, actual)
    orphan = MapSet.difference(actual, declared)

    missing_issues =
      Enum.map(missing, fn field ->
        "#{inspect(schema)} declares field :#{field} but #{table} has no such column"
      end)

    orphan_issues =
      orphan
      |> Enum.reject(&orphan_allowed?(table, &1))
      |> Enum.map(fn col ->
        "#{table} has column #{col} but #{inspect(schema)} doesn't declare it"
      end)

    missing_issues ++ orphan_issues
  end

  # Tables that exist in the DB but no Ecto schema points at them.
  # Allowlisted ones (Oban, schema_migrations) are skipped; anything
  # else is reported so an operator can decide whether to model it
  # or drop it.
  defp verify_orphan_tables(schemas) do
    used_tables = MapSet.new(schemas, & &1.__schema__(:source))
    db_tables = MapSet.new(query_tables())

    db_tables
    |> MapSet.difference(used_tables)
    |> Enum.reject(&Map.has_key?(@known_orphans, &1))
    |> Enum.map(fn table ->
      "DB table #{table} has no Ecto schema (add one, drop the table, or allowlist in @known_orphans)"
    end)
  end

  defp orphan_allowed?(table, _col) do
    case Map.get(@known_orphans, table) do
      :all -> true
      cols when is_list(cols) -> false
      nil -> false
    end
  end

  defp query_columns(table) do
    {:ok, %{rows: rows}} =
      GBrain.Repo.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
        [table]
      )

    Enum.map(rows, fn [name] -> String.to_atom(name) end)
  end

  defp query_tables do
    {:ok, %{rows: rows}} =
      GBrain.Repo.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
        []
      )

    Enum.map(rows, fn [name] -> name end)
  end
end
