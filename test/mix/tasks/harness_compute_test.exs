defmodule Mix.Tasks.Gbrain.Harness.ComputeTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Harness.Compute

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "run/1" do
    test "missing HARNESS env → Mix.raise" do
      System.delete_env("HARNESS")
      assert_raise Mix.Error, ~r/HARNESS=/, fn -> Compute.run([]) end
    end

    test "unknown harness id → Mix.raise" do
      System.put_env("HARNESS", "999999")
      assert_raise Mix.Error, ~r/No harness with id/, fn -> Compute.run([]) end
    end

    test "harness without a machine → prints state/events/diagnosis sections" do
      harness = harness_fixture(org_fixture())
      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Compute.run([])
        end)

      assert out =~ "State"
      assert out =~ "Diagnosis"
      # No-machine brain → :missing tag, no events section.
      assert out =~ ":missing"
      assert out =~ "never been provisioned"
    end
  end
end
