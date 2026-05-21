defmodule Mix.Tasks.Gbrain.Harness.InfoTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Harness.Info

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
      assert_raise Mix.Error, ~r/HARNESS/, fn -> Info.run([]) end
    end

    test "unknown harness id → Mix.raise" do
      System.put_env("HARNESS", "999999")
      assert_raise Mix.Error, ~r/No harness with id/, fn -> Info.run([]) end
    end

    test "harness without a container prints headers + the 'no container' skip note" do
      harness = harness_fixture(org_fixture(), name: "Civic Watch")
      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Info.run([])
        end)

      assert out =~ "Brain"
      assert out =~ "Civic Watch"
      assert out =~ "Machine"
      assert out =~ "Derived status"
      assert out =~ "no container"
    end
  end
end
