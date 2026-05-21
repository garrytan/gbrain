defmodule GBrainCredo.RestrictExecChecksTest do
  @moduledoc """
  Pins both RestrictHarnessesExec + RestrictMemoriesExec — twin
  checks that bar new `*.exec/2` callers outside their allow-list.
  Same shape; bundled in one file to share the Credo.SourceFile
  setup.
  """
  use ExUnit.Case, async: false

  alias GBrainCredo.RestrictHarnessesExec
  alias GBrainCredo.RestrictMemoriesExec

  setup_all do
    {:ok, _} = Application.ensure_all_started(:credo)
    :ok
  end

  defp source(code) do
    Credo.SourceFile.parse(code, "lib/sample.ex")
  end

  describe "RestrictHarnessesExec" do
    test "allow-listed module → no issues" do
      # `Mix.Tasks.Gbrain.Harness.Exec` is in the default allow-list.
      code = """
      defmodule Mix.Tasks.Gbrain.Harness.Exec do
        def run(_), do: GBrain.Harnesses.exec(harness, ["ls"])
      end
      """

      assert RestrictHarnessesExec.run(source(code), []) == []
    end

    test "non-allow-listed module calling Harnesses.exec → flag" do
      code = """
      defmodule App.SneakyCaller do
        def go(h), do: GBrain.Harnesses.exec(h, ["ls"])
      end
      """

      assert [%Credo.Issue{} | _] = RestrictHarnessesExec.run(source(code), [])
    end

    test "non-allow-listed but no Harnesses.exec call → no issues" do
      code = """
      defmodule App.Bystander do
        def go, do: :ok
      end
      """

      assert RestrictHarnessesExec.run(source(code), []) == []
    end
  end

  describe "RestrictMemoriesExec" do
    test "allow-listed module → no issues" do
      code = """
      defmodule Mix.Tasks.Gbrain.Brain.Exec do
        def run(_), do: GBrain.Memories.exec(mem, ["ls"])
      end
      """

      assert RestrictMemoriesExec.run(source(code), []) == []
    end

    test "non-allow-listed module calling Memories.exec → flag" do
      code = """
      defmodule App.SneakyCaller do
        def go(m), do: GBrain.Memories.exec(m, ["ls"])
      end
      """

      assert [%Credo.Issue{} | _] = RestrictMemoriesExec.run(source(code), [])
    end

    test "non-allow-listed module calling bare Memories.exec → flag" do
      # The walker recognizes the bare `Memories.exec(...)` shape too,
      # not just the fully-qualified `GBrain.Memories.exec(...)` shape.
      code = """
      defmodule App.SneakyCaller do
        alias GBrain.Memories
        def go(m), do: Memories.exec(m, ["ls"])
      end
      """

      assert [%Credo.Issue{} | _] = RestrictMemoriesExec.run(source(code), [])
    end
  end
end
