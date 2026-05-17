defmodule GBrain.HarnessesDeriveStatusTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.{Harnesses, Machines}
  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine

  defp harness_with_machine!(attrs) do
    {health, attrs} = Keyword.pop(attrs, :health, :__none__)
    {aged, attrs} = Keyword.pop(attrs, :aged, false)
    harness = harness_fixture(org_fixture())

    machine_attrs =
      [adapter: :docker, status: :pending]
      |> Keyword.merge(attrs)
      |> Map.new()

    machine = struct(Machine, machine_attrs) |> Repo.insert!()

    machine =
      if aged do
        # Back-date past the 180s boot-warmup window so derive_status
        # surfaces the underlying health rather than the :booting
        # shortcut. Mirrors the chat LV test's `aged: true` helper.
        five_minutes_ago = DateTime.add(DateTime.utc_now(), -300, :second)

        machine
        |> Ecto.Changeset.change(%{inserted_at: five_minutes_ago})
        |> Repo.update!()
      else
        machine
      end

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

  describe "derive_status/2 — :running splits on machine_health (post-warmup)" do
    # `aged: true` exits the 180s boot-warmup window so derive_status
    # surfaces the underlying observed health rather than the
    # :booting shortcut that masks fresh-machine probe noise.

    test ":running when health row is :healthy (always — warmup-independent)" do
      {harness, _m} = harness_with_machine!(status: :running, health: :healthy)
      assert Harnesses.derive_status(harness) == :running
    end

    test ":degraded when health row is :degraded and machine is past warmup" do
      {harness, _m} = harness_with_machine!(status: :running, health: :degraded, aged: true)
      assert Harnesses.derive_status(harness) == :degraded
    end

    test ":unreachable when health row is :unreachable (always — warmup-independent)" do
      {harness, _m} = harness_with_machine!(status: :running, health: :unreachable)
      assert Harnesses.derive_status(harness) == :unreachable
    end

    test ":unreachable when health row is :unknown and machine is past warmup" do
      {harness, _m} = harness_with_machine!(status: :running, health: :unknown, aged: true)
      assert Harnesses.derive_status(harness) == :unreachable
    end
  end

  describe "derive_status/2 — :running on a fresh machine surfaces :booting" do
    # Inside the boot-warmup window (180s from machine.inserted_at)
    # the "soft" health signals (:degraded, :unknown, :starting, no
    # row yet) get hidden behind :booting so a brand-new brain
    # doesn't read as broken while its workload is still standing
    # up. Hard failures (:unreachable) still surface as-is.

    test ":booting when health row is :starting" do
      {harness, _m} = harness_with_machine!(status: :running, health: :starting)
      assert Harnesses.derive_status(harness) == :booting
    end

    test ":booting when health row is :degraded inside warmup" do
      {harness, _m} = harness_with_machine!(status: :running, health: :degraded)
      assert Harnesses.derive_status(harness) == :booting
    end

    test ":booting when health row is :unknown inside warmup" do
      {harness, _m} = harness_with_machine!(status: :running, health: :unknown)
      assert Harnesses.derive_status(harness) == :booting
    end

    test ":booting when no health row exists yet" do
      {harness, _m} = harness_with_machine!(status: :running)
      assert Harnesses.derive_status(harness) == :booting
    end
  end
end
