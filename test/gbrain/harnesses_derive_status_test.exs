defmodule GBrain.HarnessesDeriveStatusTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Harnesses
  alias GBrain.Harnesses.Machine

  defp harness_with_machine!(attrs) do
    harness = harness_fixture(org_fixture())
    attrs = Keyword.merge([harness_id: harness.id, adapter: :docker, status: :pending], attrs)

    machine = struct(Machine, attrs) |> Repo.insert!()
    {harness, machine}
  end

  describe "derive_status/2 — lifecycle states pass through directly" do
    test ":no_machine when the brain has never been provisioned" do
      harness = harness_fixture(org_fixture())
      assert Harnesses.derive_status(harness) == :no_machine
    end

    test ":pending renders directly" do
      {harness, _m} = harness_with_machine!(status: :pending)
      assert Harnesses.derive_status(harness) == :pending
    end

    test ":provisioning renders directly (booting)" do
      {harness, _m} = harness_with_machine!(status: :provisioning)
      assert Harnesses.derive_status(harness) == :provisioning
    end

    test ":stopped renders directly (shutting down/down)" do
      {harness, _m} = harness_with_machine!(status: :stopped)
      assert Harnesses.derive_status(harness) == :stopped
    end

    test ":upgrading renders directly (recreate-on-current-image in flight)" do
      {harness, _m} = harness_with_machine!(status: :upgrading)
      assert Harnesses.derive_status(harness) == :upgrading
    end

    test ":destroyed renders directly" do
      {harness, _m} = harness_with_machine!(status: :destroyed)
      assert Harnesses.derive_status(harness) == :destroyed
    end

    test ":destroying renders directly so the UI shows teardown in flight" do
      {harness, _m} = harness_with_machine!(status: :destroying)
      assert Harnesses.derive_status(harness) == :destroying
    end

    test "lifecycle :degraded (set by adapter failure) renders directly" do
      {harness, _m} = harness_with_machine!(status: :degraded)
      assert Harnesses.derive_status(harness) == :degraded
    end
  end

  describe "derive_status/2 — :running splits on observed reality" do
    test ":running when machine is :running AND agent presence fresh AND :ok" do
      now = DateTime.utc_now()

      {harness, _m} =
        harness_with_machine!(
          status: :running,
          last_agent_at: now,
          last_agent_status: :ok
        )

      assert Harnesses.derive_status(harness, now) == :running
    end

    test ":degraded when agent meta says gateway_ok=false (last_agent_status is :degraded)" do
      now = DateTime.utc_now()

      {harness, _m} =
        harness_with_machine!(
          status: :running,
          last_agent_at: now,
          last_agent_status: :degraded
        )

      assert Harnesses.derive_status(harness, now) == :degraded
    end

    test ":unreachable when last_agent_at is nil — agent has never reported" do
      now = DateTime.utc_now()
      {harness, _m} = harness_with_machine!(status: :running, last_agent_at: nil)

      assert Harnesses.derive_status(harness, now) == :unreachable
    end

    test ":unreachable when last_agent_at is older than 90s — presence has gone stale" do
      now = DateTime.utc_now()
      stale_at = DateTime.add(now, -100, :second)

      {harness, _m} =
        harness_with_machine!(
          status: :running,
          last_agent_at: stale_at,
          last_agent_status: :ok
        )

      assert Harnesses.derive_status(harness, now) == :unreachable
    end

    test "stale beats degraded — if the brain is stale we don't pretend we know its agent state" do
      now = DateTime.utc_now()
      stale_at = DateTime.add(now, -100, :second)

      {harness, _m} =
        harness_with_machine!(
          status: :running,
          last_agent_at: stale_at,
          last_agent_status: :degraded
        )

      assert Harnesses.derive_status(harness, now) == :unreachable
    end

    test "fresh boundary: 89s ago is still :running, 91s is :unreachable" do
      now = DateTime.utc_now()
      just_in = DateTime.add(now, -89, :second)
      just_out = DateTime.add(now, -91, :second)

      {brain_a, _} =
        harness_with_machine!(status: :running, last_agent_at: just_in, last_agent_status: :ok)

      {brain_b, _} =
        harness_with_machine!(status: :running, last_agent_at: just_out, last_agent_status: :ok)

      assert Harnesses.derive_status(brain_a, now) == :running
      assert Harnesses.derive_status(brain_b, now) == :unreachable
    end
  end
end
