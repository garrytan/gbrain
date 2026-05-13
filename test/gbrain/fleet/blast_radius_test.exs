defmodule GBrain.Fleet.BlastRadiusTest do
  @moduledoc """
  Pins the per-machine and per-org rate limits that keep `Fleet.Recovery`
  from cascading recovery attempts into an outage. The config readers
  are also exercised so a misconfigured per-target override surfaces
  in test, not in prod.
  """
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Fleet.BlastRadius
  alias GBrain.Machines

  describe "config readers" do
    test "default caps are non-zero (deadlock guard)" do
      assert BlastRadius.max_concurrent_provisioning() > 0
      assert BlastRadius.max_concurrent_upgrading() > 0
      assert BlastRadius.max_recovery_attempts_per_machine_per_hour() > 0
      assert BlastRadius.max_recovery_attempts_per_org_per_hour() > 0
    end
  end

  describe "can_recover_machine?/1" do
    setup do
      harness = harness_fixture(org_fixture())
      {_, machine} = with_machine(harness, %{status: :running})
      %{machine: machine}
    end

    test "true when the machine has zero recent attempts", %{machine: machine} do
      assert BlastRadius.can_recover_machine?(machine)
    end

    test "false once the per-machine hourly cap is hit", %{machine: machine} do
      cap = BlastRadius.max_recovery_attempts_per_machine_per_hour()

      for n <- 1..cap do
        {:ok, row} = Machines.start_recovery_attempt(machine, n, "restart")
        {:ok, _} = Machines.finish_recovery_attempt(row, :ok)
      end

      refute BlastRadius.can_recover_machine?(machine),
             "should refuse a #{cap + 1}th attempt within the hour"
    end

    test "old attempts (>1h) don't count against the cap", %{machine: machine} do
      cap = BlastRadius.max_recovery_attempts_per_machine_per_hour()
      old_ts = DateTime.utc_now() |> DateTime.add(-2 * 3600, :second)

      for _ <- 1..cap do
        # Insert directly with an older started_at to bypass the
        # changeset's default-to-now.
        {:ok, _} =
          %GBrain.Machines.RecoveryAttempt{}
          |> Ecto.Changeset.change(%{
            machine_id: machine.id,
            attempt_count: 1,
            action: "restart",
            started_at: old_ts,
            finished_at: old_ts,
            result: "ok"
          })
          |> GBrain.Repo.insert()
      end

      assert BlastRadius.can_recover_machine?(machine),
             "stale attempts shouldn't keep the cap closed"
    end
  end

  describe "can_recover_org?/1" do
    setup do
      org = org_fixture()
      h1 = harness_fixture(org)
      h2 = harness_fixture(org)
      {_, m1} = with_machine(h1, %{status: :running})
      {_, m2} = with_machine(h2, %{status: :running})
      %{org: org, m1: m1, m2: m2}
    end

    test "spreads count across all machines in the org", %{org: org, m1: m1, m2: m2} do
      cap = BlastRadius.max_recovery_attempts_per_org_per_hour()

      # Each machine gets half (round-down) so we stay under the
      # per-machine cap but cross the per-org one.
      per_machine = div(cap, 2) + 1

      for n <- 1..per_machine do
        {:ok, _} =
          %GBrain.Machines.RecoveryAttempt{}
          |> Ecto.Changeset.change(%{
            machine_id: m1.id,
            attempt_count: n,
            action: "restart",
            started_at: DateTime.utc_now(),
            finished_at: DateTime.utc_now(),
            result: "ok"
          })
          |> GBrain.Repo.insert()
      end

      for n <- 1..per_machine do
        {:ok, _} =
          %GBrain.Machines.RecoveryAttempt{}
          |> Ecto.Changeset.change(%{
            machine_id: m2.id,
            attempt_count: n,
            action: "restart",
            started_at: DateTime.utc_now(),
            finished_at: DateTime.utc_now(),
            result: "ok"
          })
          |> GBrain.Repo.insert()
      end

      refute BlastRadius.can_recover_org?(org.id),
             "two machines each at half-cap should still trip the org cap"
    end
  end

  describe "can_provision? / can_upgrade?" do
    test "true when nothing is in flight (no machines created)" do
      assert BlastRadius.can_provision?()
      assert BlastRadius.can_upgrade?()
    end
  end
end
