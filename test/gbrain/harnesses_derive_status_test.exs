defmodule GBrain.HarnessesDeriveStatusTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.{Harnesses, Machines}
  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine

  defp harness_with_machine!(attrs) do
    {health, attrs} = Keyword.pop(attrs, :health, :__none__)
    harness = harness_fixture(org_fixture())

    machine_attrs =
      [adapter: :docker, status: :pending]
      |> Keyword.merge(attrs)
      |> Map.new()

    machine = struct(Machine, machine_attrs) |> Repo.insert!()

    {:ok, harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    if health != :__none__ do
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: health,
          last_probed_at: DateTime.utc_now(),
          layer: :app
        })
    end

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

  describe "derive_status/2 — :running splits on machine_health" do
    test ":running when health row is :healthy" do
      {harness, _m} = harness_with_machine!(status: :running, health: :healthy)
      assert Harnesses.derive_status(harness) == :running
    end

    test ":degraded when health row is :degraded" do
      {harness, _m} = harness_with_machine!(status: :running, health: :degraded)
      assert Harnesses.derive_status(harness) == :degraded
    end

    test ":unreachable when health row is :unreachable" do
      {harness, _m} = harness_with_machine!(status: :running, health: :unreachable)
      assert Harnesses.derive_status(harness) == :unreachable
    end

    test ":running when health row is :starting (don't scare the user during boot)" do
      {harness, _m} = harness_with_machine!(status: :running, health: :starting)
      assert Harnesses.derive_status(harness) == :running
    end

    test ":unreachable when health row is :unknown (we don't have a signal)" do
      {harness, _m} = harness_with_machine!(status: :running, health: :unknown)
      assert Harnesses.derive_status(harness) == :unreachable
    end

    test ":running when no health row exists — pre-probe fresh provision" do
      {harness, _m} = harness_with_machine!(status: :running)
      assert Harnesses.derive_status(harness) == :running
    end
  end
end
