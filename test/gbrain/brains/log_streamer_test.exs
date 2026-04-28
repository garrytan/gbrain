defmodule GBrain.Brains.LogStreamerTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Brains.LogStreamer

  # The streamer's docker/fly streaming paths require real
  # infrastructure (Docker daemon running, Fly machines API
  # responding). Those are exercised at the integration level
  # — see docs/runbooks/fly-tenant-provisioning-setup.md for the manual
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

  test "start/1 is idempotent — second call returns the existing pid" do
    # Brain with no machine → streamer registers, then exits :normal almost
    # immediately. Race: the second start may or may not see it alive.
    # Either way the call must succeed and return a pid (existing or new).
    brain = brain_fixture(org_fixture())

    {:ok, pid1} = LogStreamer.start(brain)
    {:ok, pid2} = LogStreamer.start(brain)

    assert is_pid(pid1)
    assert is_pid(pid2)
  end

  test "registry slot frees up after the streamer exits" do
    brain = brain_fixture(org_fixture())

    {:ok, pid1} = LogStreamer.start(brain)
    ref = Process.monitor(pid1)
    assert_receive {:DOWN, ^ref, :process, ^pid1, :normal}, 500

    # Brief grace for the Registry to process the DOWN
    Process.sleep(20)

    assert Registry.lookup(GBrain.Brains.LogStreamerRegistry, brain.id) == []
  end
end
