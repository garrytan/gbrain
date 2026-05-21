defmodule Mix.Tasks.Gbrain.Fleet.InventoryTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Fleet.Inventory

  describe "run/1" do
    test "empty fleet → 'no brains in the system'" do
      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Inventory.run([])
        end)

      assert out =~ "no brains in the system"
    end

    test "with brains → prints the table form" do
      org = org_fixture(name: "Acme")
      _ = harness_fixture(org, name: "Civic Watch")

      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Inventory.run([])
        end)

      assert out =~ "brain(s):"
      assert out =~ "Civic Watch"
    end

    test "--distribution → prints the frequency-count form" do
      org = org_fixture()
      _ = harness_fixture(org)

      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Inventory.run(["--distribution"])
        end)

      assert out =~ "frequency counts"
      assert out =~ "by runtime image"
    end
  end
end
