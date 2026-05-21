defmodule Mix.Tasks.Gbrain.Harness.AskTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Harness.Ask

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "run/1" do
    test "empty message → Mix.raise" do
      assert_raise Mix.Error, ~r/Pass a message/, fn -> Ask.run([]) end
    end

    test "missing HARNESS env → Mix.raise" do
      System.delete_env("HARNESS")

      assert_raise Mix.Error, ~r/Pass HARNESS=/, fn ->
        Ask.run(["hello"])
      end
    end

    test "unknown harness id → Mix.raise" do
      System.put_env("HARNESS", "999999")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        Ask.run(["hello"])
      end
    end

    test "harness without a machine → 'ask failed: :no_machine'" do
      harness = harness_fixture(org_fixture())
      System.put_env("HARNESS", Integer.to_string(harness.id))

      assert_raise Mix.Error, ~r/ask failed.*no_machine/, fn ->
        Ask.run(["hello"])
      end
    end
  end
end
