defmodule Mix.Tasks.FleetUpgradeAndPingTest do
  @moduledoc """
  Mix-task surface for two diagnostic tasks at low coverage:

    - gbrain.fleet.upgrade — rolling upgrade orchestrator
    - gbrain.harness.ping — TCP-only latency probe

  Pin the non-network branches:
    fleet.upgrade: bad switch, --plan with empty drift, --plan
                   alongside drifted set
    harness.ping:  missing HARNESS, unknown harness id, no-endpoint
  """
  use GBrain.DataCase, async: false

  import ExUnit.CaptureIO
  import GBrain.TestHelpers

  describe "Mix.Tasks.Gbrain.Fleet.Upgrade" do
    test "unknown switch → Mix.raise" do
      assert_raise Mix.Error, ~r/Unknown options/, fn ->
        Mix.Tasks.Gbrain.Fleet.Upgrade.run(["--bogus"])
      end
    end

    test "empty drift set → 'Nothing to do'" do
      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Gbrain.Fleet.Upgrade.run([])
        end)

      assert out =~ "Fleet rolling upgrade"
      assert out =~ "Drifted (actionable) tenants: 0"
      assert out =~ "Nothing to do"
    end

    test "--plan with empty drift → prints + bails before execute" do
      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Gbrain.Fleet.Upgrade.run(["--plan"])
        end)

      assert out =~ "Drifted (actionable) tenants: 0"
      refute out =~ "Rolling"
    end
  end

  describe "Mix.Tasks.Gbrain.Harness.Ping" do
    setup do
      prior = System.get_env("HARNESS")

      on_exit(fn ->
        if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
      end)

      :ok
    end

    test "missing HARNESS → Mix.raise" do
      System.delete_env("HARNESS")

      assert_raise Mix.Error, ~r/HARNESS/, fn ->
        Mix.Tasks.Gbrain.Harness.Ping.run([])
      end
    end

    test "non-integer HARNESS → Mix.raise" do
      System.put_env("HARNESS", "abc")

      assert_raise Mix.Error, ~r/BRAIN must be a positive integer/, fn ->
        Mix.Tasks.Gbrain.Harness.Ping.run([])
      end
    end

    test "unknown HARNESS id → Mix.raise" do
      System.put_env("HARNESS", "999999")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        Mix.Tasks.Gbrain.Harness.Ping.run([])
      end
    end

    test "harness with no endpoint → Mix.raise" do
      harness = harness_fixture(org_fixture())
      System.put_env("HARNESS", Integer.to_string(harness.id))

      assert_raise Mix.Error, ~r/brain has no endpoint/, fn ->
        capture_io(fn -> Mix.Tasks.Gbrain.Harness.Ping.run([]) end)
      end
    end
  end
end
