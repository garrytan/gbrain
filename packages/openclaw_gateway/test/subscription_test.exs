defmodule OpenclawGateway.SubscriptionTest do
  use ExUnit.Case, async: false

  @moduledoc """
  Unit tests for `OpenclawGateway.Subscription`'s message-handling
  logic. We exercise the GenServer's `handle_info` clauses directly
  with synthetic gun messages — no real WS connection — so the tests
  stay fast and don't need a fake gateway server.

  The end-to-end "subscribe against a real gateway" check lives on
  the consumer side (gbrain's `SessionSubscriber`).
  """

  alias OpenclawGateway.Subscription

  setup do
    listener = self()
    monitor = Process.monitor(listener)

    state = %{
      conn: :fake_conn,
      stream_ref: :fake_stream,
      listener_pid: listener,
      listener_monitor: monitor,
      method: "sessions.messages.subscribe",
      method_id: "abc"
    }

    {:ok, state: state}
  end

  describe "handle_info/2 — gateway frames" do
    test "forwards event frames to the listener as :gateway_event", %{state: state} do
      frame = %{
        "type" => "event",
        "event" => "session.tool",
        "payload" => %{"tool" => "fetch", "url" => "https://example.com"}
      }

      msg = {:gun_ws, :fake_conn, :fake_stream, {:text, Jason.encode!(frame)}}

      assert {:noreply, ^state} = Subscription.handle_info(msg, state)
      assert_receive {:gateway_event, ^frame}, 100
    end

    test "ignores non-event frames silently (no listener message)", %{state: state} do
      # A `res` frame for some method id we no longer track — drop it,
      # don't error, don't notify the listener.
      frame = %{"type" => "res", "id" => "stale", "ok" => true, "payload" => %{}}
      msg = {:gun_ws, :fake_conn, :fake_stream, {:text, Jason.encode!(frame)}}

      assert {:noreply, ^state} = Subscription.handle_info(msg, state)
      refute_receive {:gateway_event, _}, 50
    end

    test "tolerates malformed JSON without crashing", %{state: state} do
      msg = {:gun_ws, :fake_conn, :fake_stream, {:text, "not-json{"}}
      assert {:noreply, ^state} = Subscription.handle_info(msg, state)
      refute_receive {:gateway_event, _}, 50
    end
  end

  describe "handle_info/2 — disconnects" do
    test "WS close → notify listener with :gateway_closed and stop", %{state: state} do
      msg = {:gun_ws, :fake_conn, :fake_stream, {:close, 1000, "bye"}}
      assert {:stop, :normal, ^state} = Subscription.handle_info(msg, state)
      assert_receive {:gateway_closed, {:closed, 1000, "bye"}}, 100
    end

    test "gun transport down → notify listener and stop", %{state: state} do
      msg = {:gun_down, :fake_conn, :http, :closed, []}
      assert {:stop, :normal, ^state} = Subscription.handle_info(msg, state)
      assert_receive {:gateway_closed, {:gun_down, :closed}}, 100
    end

    test "listener DOWN → stop without notifying (listener is gone)", %{state: state} do
      msg = {:DOWN, state.listener_monitor, :process, state.listener_pid, :crashed}
      assert {:stop, :normal, ^state} = Subscription.handle_info(msg, state)
    end

    test "stray messages are ignored without crashing", %{state: state} do
      assert {:noreply, ^state} = Subscription.handle_info(:something_random, state)
      assert {:noreply, ^state} = Subscription.handle_info({:gun_response, :other}, state)
    end
  end
end
