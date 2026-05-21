defmodule Mix.Tasks.Gbrain.Harness.DeleteTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Harness.Delete

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "run/1" do
    test "destroys an existing harness (skip-stripe)" do
      harness = harness_fixture(org_fixture())
      System.put_env("HARNESS", Integer.to_string(harness.id))

      ExUnit.CaptureIO.capture_io(fn ->
        Mix.shell(Mix.Shell.IO)
        Delete.run(["--skip-stripe"])
      end)

      refute GBrain.Repo.get(GBrain.Harnesses.Harness, harness.id)
    end

    test "missing HARNESS → Mix.raise" do
      System.delete_env("HARNESS")

      assert_raise Mix.Error, ~r/Pass HARNESS=/, fn ->
        Delete.run([])
      end
    end

    test "non-integer HARNESS → Mix.raise" do
      System.put_env("HARNESS", "not-a-number")

      assert_raise Mix.Error, ~r/must be an integer/, fn ->
        Delete.run([])
      end
    end

    test "unknown harness id → Mix.raise" do
      System.put_env("HARNESS", "-1")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        Delete.run([])
      end
    end
  end
end
