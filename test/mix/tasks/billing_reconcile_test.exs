defmodule Mix.Tasks.Gbrain.Billing.ReconcileTest do
  use GBrainWeb.ConnCase, async: false

  alias Mix.Tasks.Gbrain.Billing.Reconcile

  describe "run/1" do
    test "clean metering → '✓ Clean.' (no exit)" do
      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Reconcile.run([])
        end)

      assert out =~ "Metering reconciliation"
      assert out =~ "Clean."
    end
  end
end
