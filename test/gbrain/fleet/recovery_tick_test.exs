defmodule GBrain.Fleet.RecoveryTickTest do
  @moduledoc """
  Drives `GBrain.Fleet.Recovery.handle_info(:tick, state)` directly
  so we exercise the tick body (`do_tick`), `safe_consider/2`,
  `consider/2`, `attempt/2`, and `execute_action/2` without booting
  the supervised singleton. Mirrors the pattern from
  `HealthMonitorTickTest`.

  Goals here:

    * `:tick` with no candidates is a no-op
    * a candidate at attempt 1 fires `:restart`, writes an attempt row,
      broadcasts on the recovery topic, and finalizes the row
    * an in-flight (`finished_at: nil`) attempt suppresses the candidate
      from being picked up (the existing tick should ignore it)
    * a candidate whose cooldown hasn't elapsed is deferred (no new
      row written)
    * a candidate at attempt 4 is gated by the `:infinity` cooldown
      and no row is written
    * a candidate past `max_attempts` is left alone — no new row,
      no telemetry spam
    * `execute_action(:restart, %Machine{external_id: nil})` returns
      `{:error, :no_external_id}` — pinned via the public chain by
      attempting recovery on a candidate without an external id
  """

  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Fleet.Recovery
  alias GBrain.Infra.Adapters.Stub
  alias GBrain.Machines
  alias GBrain.Machines.RecoveryAttempt
  alias GBrain.Repo

  # ── Helpers ──────────────────────────────────────────────────────

  defp unreachable_health(machine, failures \\ 5) do
    {:ok, _} =
      Machines.upsert_health(machine, %{
        status: :unreachable,
        reason: "test",
        layer: :app,
        consecutive_failures: failures,
        last_probed_at: DateTime.utc_now(),
        last_l1: "unknown",
        last_l2: "unreachable"
      })

    machine
  end

  defp candidate_machine(attrs \\ %{}) do
    harness = harness_fixture(org_fixture())

    {_harness, machine} =
      with_machine(
        harness,
        Map.merge(
          %{
            status: :degraded,
            external_id: "mach-#{System.unique_integer([:positive])}"
          },
          attrs
        )
      )

    unreachable_health(machine)
  end

  defp subscribe_recovery(machine_id) do
    :ok = Phoenix.PubSub.subscribe(GBrain.PubSub, Machines.recovery_topic(machine_id))
  end

  defp attach_escalated_telemetry do
    parent = self()
    handler_id = "test-#{:erlang.unique_integer([:positive])}"

    :telemetry.attach(
      handler_id,
      [:gbrain, :fleet, :recovery, :escalated],
      fn event, measurements, metadata, _ ->
        send(parent, {:telemetry, event, measurements, metadata})
      end,
      nil
    )

    ExUnit.Callbacks.on_exit(fn -> :telemetry.detach(handler_id) end)
    :ok
  end

  # ── Tick body — empty / inert ────────────────────────────────────

  describe "handle_info(:tick) — empty fleet" do
    test "no candidates → no row writes, returns {:noreply, state}" do
      before_rows = Repo.aggregate(RecoveryAttempt, :count, :id)

      assert {:noreply, %{}} = Recovery.handle_info(:tick, %{})

      assert Repo.aggregate(RecoveryAttempt, :count, :id) == before_rows
    end

    test "preserves the GenServer state map exactly" do
      assert {:noreply, %{passthrough: :keep_me}} =
               Recovery.handle_info(:tick, %{passthrough: :keep_me})
    end
  end

  # ── Tick body — happy path: attempt 1 → :restart ─────────────────

  describe "handle_info(:tick) — first attempt fires :restart" do
    test "writes an attempt row, broadcasts :recovery_started + :recovery_finished" do
      {:ok, agent} = Stub.start_link()
      machine = candidate_machine()
      subscribe_recovery(machine.id)

      Stub.with_agent(agent, fn ->
        assert {:noreply, %{}} = Recovery.handle_info(:tick, %{})
      end)

      # PubSub events arrive on the test pid because we subscribed.
      assert_receive {:recovery_started, %{attempt: 1, action: :restart}}, 500

      assert_receive {:recovery_finished, %{attempt: 1, action: :restart, result: :ok}},
                     500

      # One row in the DB, finalized.
      [row] = Repo.all(RecoveryAttempt)
      assert row.machine_id == machine.id
      assert row.attempt_count == 1
      assert row.action == "restart"
      assert row.result == "ok"
      assert %DateTime{} = row.finished_at

      # The adapter saw a restart_machine call routed through Machines.restart.
      calls = Stub.calls(agent)
      assert Enum.any?(calls, &match?({:restart_machine, _, _}, &1))
    end
  end

  # ── execute_action(:restart, machine_without_external_id) ────────

  describe "handle_info(:tick) — candidate without external_id" do
    test "writes the row with result=error, reason=no_external_id" do
      {:ok, agent} = Stub.start_link()

      # Build a candidate explicitly with external_id: nil — Machine
      # rows come up pending+nil from machine_fixture by default. We
      # bypass with_machine's adapter call path by inserting directly.
      harness = harness_fixture(org_fixture())
      machine = machine_fixture(%{status: :degraded, adapter: :docker})

      {:ok, _harness} =
        harness
        |> GBrain.Harnesses.Harness.attach_machine_changeset(machine.id)
        |> Repo.update()

      unreachable_health(machine)
      subscribe_recovery(machine.id)

      Stub.with_agent(agent, fn ->
        assert {:noreply, %{}} = Recovery.handle_info(:tick, %{})
      end)

      [row] = Repo.all(RecoveryAttempt)
      assert row.action == "restart"
      assert row.result == "error"
      assert row.reason =~ "no_external_id"

      assert_receive {:recovery_finished,
                      %{attempt: 1, action: :restart, result: {:error, :no_external_id}}},
                     500
    end
  end

  # ── Tick body — cooldown not elapsed → defer ─────────────────────

  describe "handle_info(:tick) — cooldown gating" do
    test "candidate with recently-finished attempt and unmet cooldown is skipped" do
      {:ok, agent} = Stub.start_link()
      machine = candidate_machine()

      # First attempt finished a moment ago. Attempt 2's cooldown is 60s.
      {:ok, attempt1} = Machines.start_recovery_attempt(machine, 1, "restart")
      {:ok, _} = Machines.finish_recovery_attempt(attempt1, :ok)

      rows_before = Repo.aggregate(RecoveryAttempt, :count, :id)

      Stub.with_agent(agent, fn ->
        assert {:noreply, %{}} = Recovery.handle_info(:tick, %{})
      end)

      # No new row — the next attempt was deferred.
      assert Repo.aggregate(RecoveryAttempt, :count, :id) == rows_before
    end
  end

  # ── Tick body — ladder upper bounds ──────────────────────────────

  describe "handle_info(:tick) — upper rungs of the ladder" do
    test "attempt 4 (escalate) is gated by an :infinity cooldown — no row, no panic" do
      # By design, `@ladder[4] = {:escalate, :infinity}`. The cooldown
      # check `cooldown_elapsed?(..., :infinity, now)` always returns
      # false, so `consider/2` returns `:ok` and writes nothing. This
      # pins that the tick body absorbs the situation cleanly instead
      # of, say, crashing on the `:infinity` cooldown value.
      {:ok, agent} = Stub.start_link()
      machine = candidate_machine()

      now = DateTime.utc_now()
      hour_ago = DateTime.add(now, -3600, :second)

      # Three finished attempts → next_count = 4 → consider hits the
      # cooldown branch with :infinity → defer.
      for n <- 1..3 do
        action = if n == 1, do: "restart", else: "recreate_machine"
        {:ok, row} = Machines.start_recovery_attempt(machine, n, action)

        {:ok, _} =
          row
          |> Ecto.Changeset.change(%{
            finished_at: hour_ago,
            result: "error",
            reason: "test"
          })
          |> Repo.update()
      end

      before_count = Repo.aggregate(RecoveryAttempt, :count, :id)

      Stub.with_agent(agent, fn ->
        assert {:noreply, %{}} = Recovery.handle_info(:tick, %{})
      end)

      # No new row written; the :infinity cooldown blocks attempt 4.
      assert Repo.aggregate(RecoveryAttempt, :count, :id) == before_count
    end

    test "past max_attempts → no new row, no telemetry spam" do
      {:ok, agent} = Stub.start_link()
      machine = candidate_machine()
      attach_escalated_telemetry()

      now = DateTime.utc_now()
      hour_ago = DateTime.add(now, -3600, :second)

      # Four prior attempts on the books — already escalated. Next
      # would be attempt 5, which is > max_attempts → consider/2
      # returns :ok without writing.
      for n <- 1..4 do
        action =
          case n do
            1 -> "restart"
            2 -> "recreate_machine"
            3 -> "recreate_machine"
            4 -> "escalate"
          end

        {:ok, row} = Machines.start_recovery_attempt(machine, n, action)

        {:ok, _} =
          row
          |> Ecto.Changeset.change(%{
            finished_at: hour_ago,
            result: "ok",
            reason: nil
          })
          |> Repo.update()
      end

      before_count = Repo.aggregate(RecoveryAttempt, :count, :id)

      Stub.with_agent(agent, fn ->
        assert {:noreply, %{}} = Recovery.handle_info(:tick, %{})
      end)

      # No new attempt row written.
      assert Repo.aggregate(RecoveryAttempt, :count, :id) == before_count

      # No telemetry — already-escalated machines don't re-emit.
      refute_receive {:telemetry, [:gbrain, :fleet, :recovery, :escalated], _, _}, 100
    end
  end

  # ── Tick body — in-flight attempt suppresses the candidate ───────

  describe "handle_info(:tick) — in-flight attempt blocks re-entry" do
    test "candidate with an unfinished attempt row is excluded by list_recovery_candidates" do
      {:ok, agent} = Stub.start_link()
      machine = candidate_machine()

      # An in-flight (unfinished) attempt row exists. Per
      # Machines.list_recovery_candidates/1, this machine should NOT
      # show up — and so the tick body must not write a second row.
      {:ok, _} = Machines.start_recovery_attempt(machine, 1, "restart")

      before_count = Repo.aggregate(RecoveryAttempt, :count, :id)

      Stub.with_agent(agent, fn ->
        assert {:noreply, %{}} = Recovery.handle_info(:tick, %{})
      end)

      assert Repo.aggregate(RecoveryAttempt, :count, :id) == before_count
    end
  end

  # ── safe_consider rescues exceptions ─────────────────────────────

  describe "safe_consider/2 / outer handle_info envelope" do
    test "tick body returns {:noreply, state} even when called with no Stub bound" do
      # No `with_agent/2` here. If `do_tick` reaches the adapter, the
      # Stub will raise "no stub agent bound" — which is the failure
      # shape `safe_consider/2` is built to absorb. The outer
      # `handle_info/2` try/rescue absorbs anything that leaks past
      # `safe_consider` too. Either way we must come out the other
      # side with `{:noreply, state}` and not crash the GenServer.
      _machine = candidate_machine()

      # Two ticks in a row: first kicks off the restart attempt and
      # blows up at the adapter (no stub agent), second sees an
      # in-flight row and is excluded from candidates.
      assert {:noreply, %{}} = Recovery.handle_info(:tick, %{})
      assert {:noreply, %{passthrough: 1}} = Recovery.handle_info(:tick, %{passthrough: 1})
    end

    test "preserves arbitrary state shapes through the rescue path" do
      # State map is opaque to the loop — must round-trip untouched.
      _machine = candidate_machine()

      state = %{ticks: 0, custom: [:a, :b], ref: make_ref()}
      assert {:noreply, ^state} = Recovery.handle_info(:tick, state)
    end
  end
end
