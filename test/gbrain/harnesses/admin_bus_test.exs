defmodule GBrain.Harnesses.AdminBusTest do
  use GBrain.DataCase, async: true

  alias GBrain.Harnesses.AdminBus

  describe "subscribe + broadcast" do
    test "subscribers receive broadcasts on the brain's topic" do
      harness_id = System.unique_integer([:positive])
      :ok = AdminBus.subscribe(harness_id)

      :ok =
        AdminBus.broadcast(harness_id, %{
          kind: :chat_user_message,
          source: :test,
          summary: "hello"
        })

      assert_receive {:admin_event, %{kind: :chat_user_message, source: :test, summary: "hello"}}
    end

    test "broadcasts include an :at timestamp when caller doesn't supply one" do
      harness_id = System.unique_integer([:positive])
      :ok = AdminBus.subscribe(harness_id)

      :ok =
        AdminBus.broadcast(harness_id, %{kind: :other, source: :test, summary: "x"})

      assert_receive {:admin_event, %{at: %DateTime{}}}
    end

    test "broadcasts default :detail to nil" do
      harness_id = System.unique_integer([:positive])
      :ok = AdminBus.subscribe(harness_id)

      :ok = AdminBus.broadcast(harness_id, %{kind: :other, source: :test, summary: "x"})

      assert_receive {:admin_event, %{detail: nil}}
    end

    test "broadcasts on one brain don't reach subscribers on another" do
      a = System.unique_integer([:positive])
      b = a + 1
      :ok = AdminBus.subscribe(a)

      :ok = AdminBus.broadcast(b, %{kind: :other, source: :test, summary: "for b"})

      refute_receive {:admin_event, _}, 100
    end

    test "no subscribers means broadcast is still :ok" do
      harness_id = System.unique_integer([:positive])
      assert :ok = AdminBus.broadcast(harness_id, %{kind: :other, source: :t, summary: "drop"})
    end
  end
end
