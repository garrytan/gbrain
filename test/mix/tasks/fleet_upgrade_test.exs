defmodule Mix.Tasks.Gbrain.Fleet.UpgradeTest do
  use GBrainWeb.ConnCase, async: false

  alias Mix.Tasks.Gbrain.Fleet.Upgrade

  describe "run/1" do
    test "no drifted tenants → 'Nothing to do.'" do
      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Upgrade.run([])
        end)

      assert out =~ "Fleet rolling upgrade"
      assert out =~ "Drifted (actionable) tenants: 0"
      assert out =~ "Nothing to do"
    end

    test "--plan mode + no drift → plan-mode info line still prints empty plan" do
      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Upgrade.run(["--plan"])
        end)

      # No tenants to upgrade → bypasses the plan-mode label too.
      assert out =~ "Nothing to do"
    end

    test "unknown option → Mix.raise" do
      assert_raise Mix.Error, ~r/Unknown options/, fn ->
        Upgrade.run(["--bogus"])
      end
    end
  end
end
