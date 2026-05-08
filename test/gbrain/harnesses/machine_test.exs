defmodule GBrain.Harnesses.MachineTest do
  use GBrain.DataCase, async: true

  alias GBrain.Harnesses.Machine
  import GBrain.TestHelpers

  describe "create_changeset/1" do
    test "valid attrs produce a valid changeset" do
      harness = harness_fixture(org_fixture())

      cs =
        Machine.create_changeset(%{
          harness_id: harness.id,
          adapter: :docker,
          status: :pending
        })

      assert cs.valid?
    end

    test "rejects unknown adapter" do
      harness = harness_fixture(org_fixture())

      cs = Machine.create_changeset(%{harness_id: harness.id, adapter: :nope})
      refute cs.valid?
      assert "is invalid" in errors_on(cs).adapter
    end

    test "requires harness_id and adapter" do
      cs = Machine.create_changeset(%{})
      refute cs.valid?
      assert "can't be blank" in errors_on(cs).harness_id
      assert "can't be blank" in errors_on(cs).adapter
    end

    test "enforces unique harness_id" do
      harness = harness_fixture(org_fixture())
      assert {:ok, _} = insert_machine(harness, :docker)

      assert {:error, cs} = insert_machine(harness, :docker)
      assert "has already been taken" in errors_on(cs).harness_id
    end
  end

  describe "transition_changeset/3" do
    test "allows pending → provisioning" do
      machine = machine_fixture(:pending)
      cs = Machine.transition_changeset(machine, :provisioning)
      assert cs.valid?
      assert cs.changes.status == :provisioning
    end

    test "allows provisioning → running" do
      machine = machine_fixture(:provisioning)
      cs = Machine.transition_changeset(machine, :running)
      assert cs.valid?
    end

    test "allows running → degraded → running" do
      machine = machine_fixture(:running)
      cs = Machine.transition_changeset(machine, :degraded)
      assert cs.valid?

      degraded = %{machine | status: :degraded}
      cs2 = Machine.transition_changeset(degraded, :running)
      assert cs2.valid?
    end

    test "allows running → stopped → running" do
      machine = machine_fixture(:running)
      assert Machine.transition_changeset(machine, :stopped).valid?
      stopped = %{machine | status: :stopped}
      assert Machine.transition_changeset(stopped, :running).valid?
    end

    test "allows running → upgrading → running (in-place image upgrade)" do
      machine = machine_fixture(:running)
      assert Machine.transition_changeset(machine, :upgrading).valid?

      upgrading = %{machine | status: :upgrading}
      assert Machine.transition_changeset(upgrading, :running).valid?
    end

    test "allows degraded → upgrading and stopped → upgrading (retry path)" do
      degraded = machine_fixture(:degraded)
      assert Machine.transition_changeset(degraded, :upgrading).valid?

      stopped = machine_fixture(:stopped)
      assert Machine.transition_changeset(stopped, :upgrading).valid?
    end

    test "allows upgrading → degraded (so a failed upgrade lands somewhere truthful)" do
      machine = machine_fixture(:upgrading)
      assert Machine.transition_changeset(machine, :degraded).valid?
    end

    test "any status can go to destroyed" do
      for status <- [:pending, :provisioning, :running, :degraded, :upgrading, :stopped] do
        machine = machine_fixture(status)
        cs = Machine.transition_changeset(machine, :destroyed)
        assert cs.valid?, "expected #{status} → destroyed to be valid"
      end
    end

    test "destroyed is terminal — no transitions out" do
      machine = machine_fixture(:destroyed)

      for target <- [:pending, :provisioning, :running, :degraded, :upgrading, :stopped] do
        cs = Machine.transition_changeset(machine, target)
        refute cs.valid?, "expected destroyed → #{target} to be invalid"
      end
    end

    test "rejects skipping pending → running" do
      machine = machine_fixture(:pending)
      cs = Machine.transition_changeset(machine, :running)
      refute cs.valid?
      assert "cannot transition from pending to running" in errors_on(cs).status
    end

    test "stays valid when transitioning to the same status" do
      machine = machine_fixture(:running)
      cs = Machine.transition_changeset(machine, :running)
      assert cs.valid?
    end

    test "writes last_healthy_at when supplied" do
      now = DateTime.utc_now() |> DateTime.truncate(:microsecond)
      machine = machine_fixture(:provisioning)
      cs = Machine.transition_changeset(machine, :running, %{last_healthy_at: now})
      assert cs.valid?
      assert cs.changes.last_healthy_at == now
    end
  end

  defp insert_machine(harness, adapter) do
    %{harness_id: harness.id, adapter: adapter, status: :pending}
    |> Machine.create_changeset()
    |> GBrain.Repo.insert()
  end

  defp machine_fixture(status) do
    harness = harness_fixture(org_fixture())
    {:ok, machine} = insert_machine(harness, :docker)

    if status == :pending do
      machine
    else
      walk_to(machine, status)
    end
  end

  defp walk_to(machine, target) do
    path =
      case target do
        :provisioning -> [:provisioning]
        :running -> [:provisioning, :running]
        :degraded -> [:provisioning, :running, :degraded]
        :upgrading -> [:provisioning, :running, :upgrading]
        :stopped -> [:provisioning, :running, :stopped]
        :destroyed -> [:destroyed]
      end

    Enum.reduce(path, machine, fn step, acc ->
      {:ok, m} = acc |> Machine.transition_changeset(step) |> GBrain.Repo.update()
      m
    end)
  end
end
