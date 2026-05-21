defmodule Mix.Tasks.Gbrain.Harness.Inference.ShutoffTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Harness.Inference.Shutoff
  alias Mix.Tasks.Gbrain.Harness.Inference.ClearShutoff
  alias GBrain.Inference

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "Shutoff.run/1" do
    test "flips an entitled harness into :shutoff state" do
      harness = harness_fixture(org_fixture())
      {:ok, _} = GBrain.Harnesses.record_entitlement(harness, "sub_test", "explorer")

      System.put_env("HARNESS", Integer.to_string(harness.id))

      ExUnit.CaptureIO.capture_io(fn ->
        Mix.shell(Mix.Shell.IO)
        Shutoff.run(["--reason", "runaway"])
      end)

      assert Inference.shutoff?({:harness, harness.id})
    end

    test "missing entitlement → Mix.raise (kill switch can't be enforced)" do
      harness = harness_fixture(org_fixture())
      # NO record_entitlement — the kill switch has nothing to flip.
      System.put_env("HARNESS", Integer.to_string(harness.id))

      assert_raise Mix.Error, ~r/has no entitlement row.*shutoff cannot be enforced/s, fn ->
        Shutoff.run(["--reason", "runaway"])
      end
    end

    test "unknown HARNESS id → Mix.raise" do
      System.put_env("HARNESS", "-1")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        Shutoff.run(["--reason", "x"])
      end
    end
  end

  describe "ClearShutoff.run/0" do
    test "clears :shutoff on an entitled harness" do
      harness = harness_fixture(org_fixture())
      {:ok, _} = GBrain.Harnesses.record_entitlement(harness, "sub_test", "explorer")
      :ok = Inference.shutoff({:harness, harness.id}, "test")
      assert Inference.shutoff?({:harness, harness.id})

      System.put_env("HARNESS", Integer.to_string(harness.id))

      ExUnit.CaptureIO.capture_io(fn ->
        Mix.shell(Mix.Shell.IO)
        ClearShutoff.run([])
      end)

      refute Inference.shutoff?({:harness, harness.id})
    end

    test "unknown HARNESS id → Mix.raise" do
      System.put_env("HARNESS", "-1")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        ClearShutoff.run([])
      end
    end
  end
end
