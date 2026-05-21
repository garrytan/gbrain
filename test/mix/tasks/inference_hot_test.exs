defmodule Mix.Tasks.Gbrain.Inference.HotTest do
  use GBrain.DataCase, async: false

  alias Mix.Tasks.Gbrain.Inference.Hot

  describe "run/1" do
    test "empty window → '(no inference calls in this window)'" do
      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Hot.run([])
        end)

      assert out =~ "Top 25 consumers"
      assert out =~ "no inference calls in this window"
    end

    test "--limit honored in the title" do
      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Hot.run(["--limit=5"])
        end)

      assert out =~ "Top 5 consumers"
    end

    test "--since honored in the 'since' text" do
      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Hot.run(["--since=1h"])
        end)

      assert out =~ "since "
    end
  end
end
