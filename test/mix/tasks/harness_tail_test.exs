defmodule Mix.Tasks.Gbrain.Harness.TailTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers
  import ExUnit.CaptureIO

  alias Mix.Tasks.Gbrain.Harness.Tail
  alias GBrain.Harnesses.AdminBus

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "run/1 — Mix.raise paths" do
    test "missing HARNESS env → Mix.raise" do
      System.delete_env("HARNESS")
      assert_raise Mix.Error, ~r/HARNESS/, fn -> Tail.run([]) end
    end

    test "unknown harness id → Mix.raise" do
      System.put_env("HARNESS", "999999")
      assert_raise Mix.Error, ~r/No harness with id/, fn -> Tail.run([]) end
    end

    test "non-integer HARNESS env → Mix.raise" do
      System.put_env("HARNESS", "not-a-number")
      assert_raise Mix.Error, ~r/must be an integer/, fn -> Tail.run([]) end
    end

    test "HARNESS with trailing garbage → Mix.raise" do
      # `Integer.parse("12abc")` returns `{12, "abc"}` — the task rejects
      # anything with a non-empty remainder, so trailing junk hits the
      # same raise as a non-numeric value.
      System.put_env("HARNESS", "12abc")
      assert_raise Mix.Error, ~r/must be an integer/, fn -> Tail.run([]) end
    end
  end

  describe "run/1 — success path" do
    setup do
      org = org_fixture()
      harness = harness_fixture(org)
      System.put_env("HARNESS", Integer.to_string(harness.id))
      %{harness: harness}
    end

    test "--limit 0 subscribes, prints header, exits immediately", %{harness: harness} do
      output =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Tail.run(["--limit", "0"])
        end)

      assert output =~ "Tailing brain ##{harness.id}"
      assert output =~ harness.name
    end

    test "--limit 1 with no filter prints one event and exits", %{harness: harness} do
      event = %{
        kind: :chat_user_message,
        source: :test,
        summary: "hello from test",
        detail: nil,
        at: ~U[2026-05-20 12:34:56Z]
      }

      broadcast_after(50, harness.id, event)

      output =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Tail.run(["--limit", "1"])
        end)

      assert output =~ "hello from test"
      assert output =~ "chat_user_message"
      # source shown in brackets
      assert output =~ "[\e[2mtest\e[0m]" or output =~ "[test]"
      # timestamp formatted as HH:MM:SS
      assert output =~ "12:34:56"
    end

    test "--limit 1 with detail map renders the detail block", %{harness: harness} do
      event = %{
        kind: :lifecycle,
        source: :worker,
        summary: "provisioned",
        detail: %{step: "create_machine", ok: true},
        at: DateTime.utc_now()
      }

      broadcast_after(50, harness.id, event)

      output =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Tail.run(["--limit", "1"])
        end)

      assert output =~ "provisioned"
      assert output =~ "step:"
      assert output =~ "create_machine"
    end

    test "--limit 1 with empty-map detail does NOT render a detail block", %{harness: harness} do
      event = %{
        kind: :pairing,
        source: :pairing_test,
        summary: "paired",
        detail: %{},
        at: DateTime.utc_now()
      }

      broadcast_after(50, harness.id, event)

      output =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Tail.run(["--limit", "1"])
        end)

      assert output =~ "paired"
      # `inspect(%{}, ...)` would render `%{}`; an empty-detail event must skip it.
      refute output =~ "\n  %{}"
    end

    test "--limit 1 with non-DateTime :at falls back to '?'", %{harness: harness} do
      event = %{
        kind: :other,
        source: :test,
        summary: "no timestamp",
        detail: nil,
        at: nil
      }

      broadcast_after(50, harness.id, event)

      output =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Tail.run(["--limit", "1"])
        end)

      assert output =~ "no timestamp"
      assert output =~ "?"
    end

    test "--kinds filter drops non-matching events and prints matching ones", %{harness: harness} do
      skip = %{
        kind: :chat_assistant_reply,
        source: :test,
        summary: "should be filtered out",
        detail: nil,
        at: DateTime.utc_now()
      }

      keep = %{
        kind: :chat_error,
        source: :test,
        summary: "should appear",
        detail: nil,
        at: DateTime.utc_now()
      }

      # Both broadcasts must land while the loop is in `receive`. Fire
      # the skip first (filtered → loop stays at count=0), then the
      # keep (count=1 → exit). Limit = 1 still guarantees a clean stop.
      broadcast_after(50, harness.id, skip)
      broadcast_after(80, harness.id, keep)

      output =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Tail.run(["--limit", "1", "--kinds", "chat_error,lifecycle"])
        end)

      assert output =~ "should appear"
      refute output =~ "should be filtered out"
    end
  end

  # Spawn a process that broadcasts `event` to harness `id` after
  # `delay_ms`. Tail.run/1 subscribes synchronously before entering
  # the receive loop, so a short delay is enough to guarantee the
  # broadcast lands after subscribe.
  defp broadcast_after(delay_ms, harness_id, event) do
    spawn(fn ->
      Process.sleep(delay_ms)
      AdminBus.broadcast(harness_id, event)
    end)
  end
end
