defmodule GBrainCredo.PutEnvRequiresOnExitTest do
  @moduledoc """
  Pins the test-only Credo check that flags Application.put_env in
  test files without a matching on_exit cleanup.
  """
  use ExUnit.Case, async: false

  alias GBrainCredo.PutEnvRequiresOnExit

  setup_all do
    {:ok, _} = Application.ensure_all_started(:credo)
    :ok
  end

  defp source(filename, code) do
    Credo.SourceFile.parse(code, filename)
  end

  describe "non-test files are ignored entirely" do
    test "lib/* file with bare put_env → no issues" do
      code = """
      defmodule App.Foo do
        def bar, do: Application.put_env(:gbrain, :foo, "bar")
      end
      """

      assert PutEnvRequiresOnExit.run(source("lib/app/foo.ex", code), []) == []
    end
  end

  describe "test files (test/**/*_test.exs)" do
    test "put_env with NO on_exit anywhere → flag" do
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        setup do
          Application.put_env(:gbrain, :leaky, "value")
          :ok
        end
        test "x", do: :ok
      end
      """

      assert [%Credo.Issue{trigger: "Application.put_env"}] =
               PutEnvRequiresOnExit.run(source("test/app/foo_test.exs", code), [])
    end

    test "put_env paired with on_exit + delete_env for SAME key → no issues" do
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        setup do
          Application.put_env(:gbrain, :clean, "value")
          on_exit(fn -> Application.delete_env(:gbrain, :clean) end)
        end
        test "x", do: :ok
      end
      """

      assert PutEnvRequiresOnExit.run(source("test/app/foo_test.exs", code), []) == []
    end

    test "put_env paired with on_exit + put_env restoring prior → no issues" do
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        setup do
          prior = Application.get_env(:gbrain, :restored)
          Application.put_env(:gbrain, :restored, "new")
          on_exit(fn -> Application.put_env(:gbrain, :restored, prior) end)
        end
        test "x", do: :ok
      end
      """

      assert PutEnvRequiresOnExit.run(source("test/app/foo_test.exs", code), []) == []
    end

    test "file has on_exit anywhere → trusted, even if cleanup doesn't match a specific key" do
      # The check uses a coarse heuristic: a file with ANY on_exit /
      # try-after is presumed to clean up correctly. Per-key precision
      # is too noisy because cleanups often live in helper functions
      # the check can't follow.
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        setup do
          Application.put_env(:gbrain, :leaky, "value")
          Application.put_env(:gbrain, :clean, "value")
          on_exit(fn -> Application.delete_env(:gbrain, :clean) end)
        end
        test "x", do: :ok
      end
      """

      # No issues — the file has an on_exit so we trust it.
      assert PutEnvRequiresOnExit.run(source("test/app/foo_test.exs", code), []) == []
    end

    test "on_exit takes a name + fn (ExUnit's 2-arg form) → still recognized" do
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        setup do
          Application.put_env(:gbrain, :clean, "value")
          on_exit(:cleanup, fn -> Application.delete_env(:gbrain, :clean) end)
        end
        test "x", do: :ok
      end
      """

      assert PutEnvRequiresOnExit.run(source("test/app/foo_test.exs", code), []) == []
    end

    test "put_env with non-literal key → skipped (can't check statically)" do
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        @key :dynamic
        setup do
          Application.put_env(:gbrain, @key, "value")
        end
      end
      """

      assert PutEnvRequiresOnExit.run(source("test/app/foo_test.exs", code), []) == []
    end

    test "multiple unpaired put_env → multiple issues" do
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        setup do
          Application.put_env(:gbrain, :one, "a")
          Application.put_env(:gbrain, :two, "b")
        end
      end
      """

      issues = PutEnvRequiresOnExit.run(source("test/app/foo_test.exs", code), [])
      assert length(issues) == 2
    end
  end
end
