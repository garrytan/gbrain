defmodule GBrain.Fleet.StatsTest do
  @moduledoc """
  Admin dashboard counters. All four functions are pure DB queries
  → assert the buckets sum to the right shape with synthetic rows.
  """

  use GBrain.DataCase, async: false

  alias GBrain.Fleet.Stats
  alias GBrain.Machines

  import GBrain.TestHelpers

  describe "by_derived_status/0" do
    test "all-zeros bucket map when no machines exist" do
      counts = Stats.by_derived_status()

      for status <- [:healthy, :degraded, :starting, :unreachable, :unknown] do
        assert Map.get(counts, status) == 0,
               "expected :#{status} to be 0, got #{inspect(counts)}"
      end
    end

    test "machines with no health row bucket under :unknown (except destroyed/destroying)" do
      _ = machine_fixture(%{status: :pending})
      _ = machine_fixture(%{status: :running})
      # destroyed + destroying lifecycle should NOT contribute to :unknown
      _ = machine_fixture(%{status: :destroyed})

      counts = Stats.by_derived_status()
      assert counts.unknown == 2
    end

    test "machines with a health row count under their status" do
      m = machine_fixture(%{status: :running, external_id: "mach-x"})
      {:ok, _} = Machines.upsert_health(m, %{status: :healthy})

      counts = Stats.by_derived_status()
      assert counts.healthy == 1
    end
  end

  describe "by_lifecycle_status/0" do
    test "zeros when no machines exist" do
      counts = Stats.by_lifecycle_status()

      for status <-
            [
              :pending,
              :provisioning,
              :running,
              :degraded,
              :upgrading,
              :stopped,
              :destroying,
              :destroyed
            ] do
        assert Map.get(counts, status) == 0
      end
    end

    test "counts machines by their lifecycle column" do
      _ = machine_fixture(%{status: :pending})
      _ = machine_fixture(%{status: :pending})
      _ = machine_fixture(%{status: :running})
      _ = machine_fixture(%{status: :destroyed})

      counts = Stats.by_lifecycle_status()
      assert counts.pending == 2
      assert counts.running == 1
      assert counts.destroyed == 1
    end
  end

  describe "in_flight_recoveries/0" do
    test "empty when no recoveries are in flight" do
      assert Stats.in_flight_recoveries() == []
    end

    test "returns started-but-not-finished attempts ordered by started_at asc" do
      m1 = machine_fixture(%{status: :running, external_id: "mach-1"})
      m2 = machine_fixture(%{status: :running, external_id: "mach-2"})

      {:ok, _a1} = Machines.start_recovery_attempt(m1, 1, "restart")
      {:ok, a2} = Machines.start_recovery_attempt(m2, 1, "restart")

      # Finish a2 — should disappear from in-flight.
      {:ok, _} = Machines.finish_recovery_attempt(a2, :ok)

      assert [%{machine_id: m1_id, action: "restart"}] = Stats.in_flight_recoveries()
      assert m1_id == m1.id
    end
  end

  describe "recent_escalations/1" do
    test "empty when no escalate rows exist" do
      assert Stats.recent_escalations(24) == []
    end

    test "returns escalate rows within the window" do
      m = machine_fixture(%{status: :running, external_id: "mach-r"})
      {:ok, attempt} = Machines.start_recovery_attempt(m, 4, "escalate")
      {:ok, _} = Machines.finish_recovery_attempt(attempt, :ok)

      [row] = Stats.recent_escalations(24)
      assert row.machine_id == m.id
      assert row.attempt_count == 4
    end

    test "escalate rows older than the window are filtered out" do
      m = machine_fixture(%{status: :running, external_id: "mach-old"})
      {:ok, attempt} = Machines.start_recovery_attempt(m, 4, "escalate")

      # Backdate started_at to ~48h ago so the 24-hour window misses.
      cutoff = DateTime.utc_now() |> DateTime.add(-48 * 3600, :second)

      {:ok, _} =
        attempt
        |> Ecto.Changeset.change(started_at: cutoff)
        |> GBrain.Repo.update()

      assert Stats.recent_escalations(24) == []
    end
  end
end
