defmodule Mix.Tasks.Gbrain.Harness.NetcheckTest do
  @moduledoc """
  Mix-task surface for harness.netcheck. The happy path needs a
  live brain on the platform's private network; here we pin the
  three pre-network branches:

    - missing HARNESS env → Mix.raise
    - unknown harness id → Mix.raise
    - harness with no endpoint → prints 'no endpoint' diag block
  """
  use GBrain.DataCase, async: false

  import ExUnit.CaptureIO
  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Harness.Netcheck

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "run/1" do
    test "missing HARNESS → Mix.raise" do
      System.delete_env("HARNESS")

      assert_raise Mix.Error, ~r/HARNESS/, fn ->
        Netcheck.run([])
      end
    end

    test "unknown harness id → Mix.raise" do
      System.put_env("HARNESS", "999999")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        Netcheck.run([])
      end
    end

    test "harness with no endpoint → prints 'no endpoint' block" do
      harness = harness_fixture(org_fixture(), name: "no-endpoint-brain")
      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Netcheck.run([])
        end)

      assert out =~ "Endpoint"
      assert out =~ "no endpoint"
      assert out =~ "mix gbrain.harness.compute HARNESS=#{harness.id}"
    end
  end
end
