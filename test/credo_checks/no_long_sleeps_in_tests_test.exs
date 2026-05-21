defmodule GBrainCredo.NoLongSleepsInTestsTest do
  @moduledoc """
  Pins the test-only Credo check that bans Process.sleep /
  :timer.sleep > 100ms.
  """
  use ExUnit.Case, async: false

  alias GBrainCredo.NoLongSleepsInTests

  setup_all do
    {:ok, _} = Application.ensure_all_started(:credo)
    :ok
  end

  defp source(filename, code) do
    Credo.SourceFile.parse(code, filename)
  end

  describe "non-test files are ignored entirely" do
    test "lib/* file with Process.sleep(2_000) → no issues" do
      code = """
      defmodule App.Foo do
        def bar, do: Process.sleep(2_000)
      end
      """

      assert NoLongSleepsInTests.run(source("lib/app/foo.ex", code), []) == []
    end

    test "test/support/ helper with Process.sleep(2_000) → no issues" do
      # Support modules aren't tests themselves — the check only fires
      # on `_test.exs` files.
      code = """
      defmodule App.TestSupport do
        def wait, do: Process.sleep(2_000)
      end
      """

      assert NoLongSleepsInTests.run(source("test/support/foo.ex", code), []) == []
    end
  end

  describe "test files (test/**/*_test.exs)" do
    test "Process.sleep with literal > 100 → emits issue" do
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        test "x", do: Process.sleep(1_100)
      end
      """

      issues = NoLongSleepsInTests.run(source("test/app/foo_test.exs", code), [])
      assert [%Credo.Issue{trigger: "Process.sleep"}] = issues
    end

    test ":timer.sleep with literal > 100 → emits issue" do
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        test "x", do: :timer.sleep(500)
      end
      """

      issues = NoLongSleepsInTests.run(source("test/app/foo_test.exs", code), [])
      assert [%Credo.Issue{trigger: ":timer.sleep"}] = issues
    end

    test "literal == 100 → accepted (boundary inclusive)" do
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        test "x", do: Process.sleep(100)
      end
      """

      assert NoLongSleepsInTests.run(source("test/app/foo_test.exs", code), []) == []
    end

    test "literal < 100 → accepted" do
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        test "x", do: Process.sleep(50)
      end
      """

      assert NoLongSleepsInTests.run(source("test/app/foo_test.exs", code), []) == []
    end

    test "non-literal argument (variable / function call) → accepted" do
      # The check can't statically prove what these evaluate to, so the
      # author's call. Catching dynamic durations would be too noisy.
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        @interval 1_000
        test "x" do
          interval = 500
          Process.sleep(@interval)
          Process.sleep(interval)
          Process.sleep(some_fn())
          :timer.sleep(@interval)
        end
      end
      """

      assert NoLongSleepsInTests.run(source("test/app/foo_test.exs", code), []) == []
    end

    test "multiple offending sleeps in one file → multiple issues" do
      code = """
      defmodule App.FooTest do
        use ExUnit.Case
        test "x", do: Process.sleep(1_000)
        test "y", do: :timer.sleep(2_000)
      end
      """

      issues = NoLongSleepsInTests.run(source("test/app/foo_test.exs", code), [])
      assert length(issues) == 2
    end
  end
end
