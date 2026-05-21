defmodule Mix.Tasks.Gbrain.Harness.ExecTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Harness.Exec

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "run/1" do
    test "empty args → Mix.raise" do
      assert_raise Mix.Error, ~r/Pass a command to run/, fn ->
        Exec.run([])
      end
    end

    test "missing HARNESS env → Mix.raise" do
      System.delete_env("HARNESS")

      assert_raise Mix.Error, ~r/Pass HARNESS=/, fn ->
        Exec.run(["openclaw", "gateway", "health"])
      end
    end

    test "non-positive HARNESS → Mix.raise" do
      System.put_env("HARNESS", "0")

      assert_raise Mix.Error, ~r/positive integer/, fn ->
        Exec.run(["openclaw"])
      end
    end

    test "unknown harness id → Mix.raise" do
      System.put_env("HARNESS", "999999")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        Exec.run(["openclaw"])
      end
    end

    test "harness without a machine → 'provision it first' Mix.raise" do
      harness = harness_fixture(org_fixture())
      System.put_env("HARNESS", Integer.to_string(harness.id))

      assert_raise Mix.Error, ~r/has no machine/, fn ->
        Exec.run(["openclaw", "gateway", "health"])
      end
    end
  end
end
