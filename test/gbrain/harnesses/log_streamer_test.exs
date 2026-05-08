defmodule GBrain.Harnesses.LogStreamerTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Harnesses.LogStreamer

  # The streamer's docker/fly streaming paths require real
  # infrastructure (Docker daemon running, Fly machines API
  # responding). Those are exercised at the integration level
  # — see docs/runbooks/target-setup.md for the manual
  # smoke. The unit tests below cover the dispatch / safety
  # guards that should hold without infrastructure.

  test "no-ops when the brain has no machine" do
    # No machine → no streaming source → no Task spawn. The pre-check
    # in `start/1` keeps the Repo lookup in the caller's process so it
    # never races a test sandbox checkin.
    harness = harness_fixture(org_fixture())

    assert {:ok, :no_op} = LogStreamer.start(harness)
    assert Registry.lookup(GBrain.Harnesses.LogStreamerRegistry, harness.id) == []
  end

  test "no-ops when the brain doesn't exist" do
    assert {:ok, :no_op} = LogStreamer.start(999_999_999)
  end
end
