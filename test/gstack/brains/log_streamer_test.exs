defmodule GStack.Brains.LogStreamerTest do
  use GStack.DataCase, async: false

  import GStack.TestHelpers

  alias GStack.Brains.LogStreamer

  # The streamer's docker/fly streaming paths require real
  # infrastructure (Docker daemon running, Fly machines API
  # responding). Those are exercised at the integration level
  # — see docs/runbooks/fly-tenants-app-setup.md for the manual
  # smoke. The unit tests below cover the dispatch / safety
  # guards that should hold without infrastructure.

  test "exits cleanly when the brain has no machine" do
    brain = brain_fixture(org_fixture())

    {:ok, pid} = LogStreamer.start(brain)
    ref = Process.monitor(pid)

    assert_receive {:DOWN, ^ref, :process, ^pid, :normal}, 500
  end

  test "exits cleanly when the brain doesn't exist" do
    {:ok, pid} = LogStreamer.start(999_999_999)
    ref = Process.monitor(pid)

    assert_receive {:DOWN, ^ref, :process, ^pid, :normal}, 500
  end
end
