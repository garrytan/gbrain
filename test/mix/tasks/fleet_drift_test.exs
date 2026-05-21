defmodule Mix.Tasks.Gbrain.Fleet.DriftTest do
  use GBrain.DataCase, async: false

  alias Mix.Tasks.Gbrain.Fleet.Drift

  describe "run/1" do
    test "empty fleet → 'no drift detected' info message" do
      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Drift.run([])
        end)

      assert out =~ "no drift detected"
    end
  end
end
