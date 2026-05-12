defmodule GBrain.Fleet.RecoveryTest do
  @moduledoc """
  Phase 2 of the fleet manager: an action ladder that auto-recovers
  machines whose health probes have failed past the threshold. These
  tests pin the pure-logic parts of the ladder — the cooldown
  predicate and the action mapping — plus the row-write side effects
  via `Machines.start_recovery_attempt` / `finish_recovery_attempt`.

  The GenServer's tick loop is intentionally NOT exercised here.
  Those paths go through `Machines.list_recovery_candidates/1` and
  the real adapter; they're best covered by the staging smoke once
  Phase 2 is deployed.
  """
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Fleet.Recovery
  alias GBrain.Machines
  alias GBrain.Machines.RecoveryAttempt

  describe "ladder/1 — recovery action mapping" do
    test "attempt 1 → restart, immediate" do
      assert {:restart, 0} = Recovery.ladder(1)
    end

    test "attempt 2 → recreate_machine after 60s" do
      assert {:recreate_machine, 60} = Recovery.ladder(2)
    end

    test "attempt 3 → recreate_machine after 5 minutes" do
      assert {:recreate_machine, 300} = Recovery.ladder(3)
    end

    test "attempt 4 → escalate, never auto-fires again" do
      assert {:escalate, :infinity} = Recovery.ladder(4)
    end

    test "past the ladder → nil (caller treats as 'no more attempts')" do
      assert is_nil(Recovery.ladder(5))
      assert is_nil(Recovery.ladder(99))
    end

    test "max_attempts/0 matches the last ladder entry" do
      assert Recovery.max_attempts() == 4
    end
  end

  describe "cooldown_elapsed?/3" do
    test "no prior attempt (last_finished_at == nil) → always elapsed" do
      assert Recovery.cooldown_elapsed?(nil, 60, ~U[2026-05-12 22:00:00Z])
      assert Recovery.cooldown_elapsed?(nil, 999_999, ~U[2026-05-12 22:00:00Z])
    end

    test ":infinity cooldown (escalation) → never elapsed" do
      refute Recovery.cooldown_elapsed?(
               ~U[2026-05-12 21:00:00Z],
               :infinity,
               ~U[2026-05-12 22:00:00Z]
             )
    end

    test "elapsed at the boundary (==) → true" do
      now = ~U[2026-05-12 22:00:00Z]
      at = ~U[2026-05-12 21:59:00Z]
      assert Recovery.cooldown_elapsed?(at, 60, now)
    end

    test "not yet elapsed → false" do
      now = ~U[2026-05-12 22:00:00Z]
      at = ~U[2026-05-12 21:59:30Z]
      refute Recovery.cooldown_elapsed?(at, 60, now)
    end
  end

  describe "Machines.start_recovery_attempt + finish_recovery_attempt" do
    setup do
      harness = harness_fixture(org_fixture())
      {harness, machine} = with_machine(harness, %{status: :degraded})
      %{harness: harness, machine: machine}
    end

    test "starts an in-flight row, finishes :ok cleanly", %{machine: machine} do
      assert {:ok, %RecoveryAttempt{} = row} =
               Machines.start_recovery_attempt(machine, 1, "restart")

      assert row.machine_id == machine.id
      assert row.attempt_count == 1
      assert row.action == "restart"
      assert is_nil(row.finished_at)
      assert is_nil(row.result)

      assert {:ok, finished} = Machines.finish_recovery_attempt(row, :ok)
      assert finished.result == "ok"
      assert %DateTime{} = finished.finished_at
    end

    test "finishes :error with the reason persisted (truncated)", %{machine: machine} do
      {:ok, row} = Machines.start_recovery_attempt(machine, 2, "recreate_machine")

      long_reason = String.duplicate("e", 3_000)
      assert {:ok, finished} = Machines.finish_recovery_attempt(row, {:error, long_reason})

      assert finished.result == "error"
      assert String.length(finished.reason) == 2_000
    end

    test "latest_recovery_attempt returns nothing for a fresh machine", %{machine: machine} do
      assert is_nil(Machines.latest_recovery_attempt(machine))
    end

    test "latest_recovery_attempt returns the most recent by started_at",
         %{machine: machine} do
      {:ok, first} = Machines.start_recovery_attempt(machine, 1, "restart")
      {:ok, _} = Machines.finish_recovery_attempt(first, :ok)

      {:ok, second} =
        Machines.start_recovery_attempt(
          %{machine | id: machine.id},
          2,
          "recreate_machine"
        )

      latest = Machines.latest_recovery_attempt(machine)
      assert latest.id == second.id
    end

    test "rejects invalid action atom strings", %{machine: machine} do
      assert {:error, changeset} =
               Machines.start_recovery_attempt(machine, 1, "rm_minus_rf_slash")

      assert "is invalid" in errors_on(changeset)[:action]
    end
  end

  describe "Machines.list_recovery_candidates/1" do
    setup do
      harness = harness_fixture(org_fixture())
      {harness, machine} = with_machine(harness, %{status: :running})
      %{harness: harness, machine: machine}
    end

    test "returns machines whose health is :unreachable past the threshold",
         %{machine: machine} do
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: :unreachable,
          reason: "test",
          layer: nil,
          consecutive_failures: 5,
          last_probed_at: DateTime.utc_now(),
          last_l1: "unknown",
          last_l2: "unreachable"
        })

      [{found, _health}] = Machines.list_recovery_candidates(3)
      assert found.id == machine.id
    end

    test "excludes machines below the threshold", %{machine: machine} do
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: :unreachable,
          consecutive_failures: 2,
          last_probed_at: DateTime.utc_now(),
          last_l1: "unknown",
          last_l2: "unreachable"
        })

      assert Machines.list_recovery_candidates(3) == []
    end

    test "excludes machines with an in-flight attempt", %{machine: machine} do
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: :unreachable,
          consecutive_failures: 5,
          last_probed_at: DateTime.utc_now(),
          last_l1: "unknown",
          last_l2: "unreachable"
        })

      # Open attempt — not yet finished
      {:ok, _} = Machines.start_recovery_attempt(machine, 1, "restart")

      assert Machines.list_recovery_candidates(3) == []
    end

    test "includes machines whose previous attempt finished", %{machine: machine} do
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: :unreachable,
          consecutive_failures: 5,
          last_probed_at: DateTime.utc_now(),
          last_l1: "unknown",
          last_l2: "unreachable"
        })

      {:ok, row} = Machines.start_recovery_attempt(machine, 1, "restart")
      {:ok, _} = Machines.finish_recovery_attempt(row, :ok)

      [{found, _}] = Machines.list_recovery_candidates(3)
      assert found.id == machine.id
    end
  end
end
