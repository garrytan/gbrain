defmodule GBrain.HarnessControl.RequestAwaitTest do
  @moduledoc """
  Pins the wait/resolve mechanics. Capabilities depend on these
  semantics — broadcast wakes a subscriber, timeout returns cleanly,
  topic scope prevents cross-capability collisions.
  """

  use ExUnit.Case, async: true

  alias GBrain.HarnessControl.RequestAwait

  describe "topic/2" do
    test "scopes by capability + action_id" do
      assert "harness_control:approval:appr_123" =
               RequestAwait.topic(:approval, "appr_123")
    end
  end

  describe "subscribe + broadcast_resolved + await" do
    test "subscriber wakes with the resolved state" do
      :ok = RequestAwait.subscribe(:approval, "appr_a")

      # Broadcast in a separate task to mimic a different process
      # flipping the row in DB and calling resolve.
      Task.async(fn ->
        Process.sleep(10)
        RequestAwait.broadcast_resolved(:approval, "appr_a", :approved)
      end)

      assert {:ok, :approved} = RequestAwait.await(:approval, "appr_a", 500)
    end

    test "timeout returns cleanly when no resolution arrives" do
      :ok = RequestAwait.subscribe(:approval, "appr_b")
      assert {:error, :timeout} = RequestAwait.await(:approval, "appr_b", 50)
    end

    test "cross-capability action_ids don't collide" do
      :ok = RequestAwait.subscribe(:approval, "shared_id")

      # A broadcast on a DIFFERENT capability with the same action_id
      # must not wake this subscriber.
      RequestAwait.broadcast_resolved(:file_pick, "shared_id", :picked)

      assert {:error, :timeout} = RequestAwait.await(:approval, "shared_id", 50)
    end
  end
end
