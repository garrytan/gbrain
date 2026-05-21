defmodule Mix.Tasks.Gbrain.Harness.Inference.UsageTest do
  use GBrain.DataCase, async: false

  alias Mix.Tasks.Gbrain.Harness.Inference.Usage

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "run/1" do
    # The happy paths are broken on main — the task calls
    # `Reports.summary({:harness, id}, since)` but `summary/2`
    # expects an integer id (the consumer tuple's not part of the
    # function signature). Every invocation past the
    # Harnesses.get/1 check raises FunctionClauseError. Pinning only
    # the earlier Mix.raise branches until that's fixed.

    test "unknown harness id → Mix.raise (before the summary call)" do
      System.put_env("HARNESS", "999999")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        Usage.run([])
      end
    end

    test "missing HARNESS env → Mix.raise" do
      System.delete_env("HARNESS")

      assert_raise Mix.Error, fn ->
        Usage.run([])
      end
    end
  end
end
