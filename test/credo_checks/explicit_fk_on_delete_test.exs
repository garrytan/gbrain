defmodule GBrainCredo.ExplicitFkOnDeleteTest do
  @moduledoc """
  Pins the migration-only Credo check that enforces every
  `references/2` carries an explicit `on_delete:` option.

  Built directly on Credo.SourceFile + the check's `run/2` callback
  — the same surface the Credo runner uses in CI.
  """
  use ExUnit.Case, async: false

  alias GBrainCredo.ExplicitFkOnDelete

  setup_all do
    {:ok, _} = Application.ensure_all_started(:credo)
    :ok
  end

  defp source(filename, code) do
    Credo.SourceFile.parse(code, filename)
  end

  describe "non-migration files are ignored entirely" do
    test "lib/* file with references/2 → no issues" do
      code = """
      defmodule App.Foo do
        def bar, do: references(:users)
      end
      """

      assert ExplicitFkOnDelete.run(source("lib/app/foo.ex", code), []) == []
    end
  end

  describe "migration files (priv/repo/migrations/...)" do
    test "references/2 without opts → emits an issue" do
      code = """
      defmodule App.Repo.Migrations.AddX do
        use Ecto.Migration
        def change do
          add :user_id, references(:users)
        end
      end
      """

      issues =
        ExplicitFkOnDelete.run(
          source("priv/repo/migrations/20260101_add_x.exs", code),
          []
        )

      assert [%Credo.Issue{trigger: "references"}] = issues
    end

    test "references/2 with opts but no :on_delete → emits an issue" do
      code = """
      defmodule App.Repo.Migrations.AddX do
        use Ecto.Migration
        def change do
          add :user_id, references(:users, null: false)
        end
      end
      """

      assert [%Credo.Issue{}] =
               ExplicitFkOnDelete.run(
                 source("priv/repo/migrations/20260101_add_x.exs", code),
                 []
               )
    end

    test "references/2 with :on_delete (any value) → no issue" do
      for value <- [":delete_all", ":nilify_all", ":restrict", ":nothing"] do
        code = """
        defmodule App.Repo.Migrations.AddX do
          use Ecto.Migration
          def change do
            add :user_id, references(:users, on_delete: #{value})
          end
        end
        """

        assert ExplicitFkOnDelete.run(
                 source("priv/repo/migrations/20260101_add_x.exs", code),
                 []
               ) == [],
               "expected on_delete: #{value} to be accepted"
      end
    end

    test "non-literal opts (e.g. references(:t, build_opts())) → accepted" do
      code = """
      defmodule App.Repo.Migrations.AddX do
        use Ecto.Migration
        def change do
          add :user_id, references(:users, build_opts())
        end
      end
      """

      assert ExplicitFkOnDelete.run(
               source("priv/repo/migrations/20260101_add_x.exs", code),
               []
             ) == []
    end
  end
end
