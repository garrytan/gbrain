defmodule GBrain.Harnesses.MachineFlyDetailTest do
  use GBrain.DataCase, async: true

  alias GBrain.Harnesses.{Machine, MachineFlyDetail}
  alias GBrain.Repo
  import GBrain.TestHelpers

  setup do
    harness = harness_fixture(org_fixture())

    {:ok, machine} =
      %{harness_id: harness.id, adapter: :fly, status: :pending}
      |> Machine.create_changeset()
      |> Repo.insert()

    {:ok, machine: machine}
  end

  test "valid attrs produce a valid changeset", %{machine: machine} do
    cs =
      MachineFlyDetail.changeset(%{
        machine_id: machine.id,
        app_name: "gbrain-tenants-staging",
        fly_machine_id: "abc123",
        volume_id: "vol_xyz",
        fly_region: "iad",
        private_host: "abc123.vm.gbrain-tenants-staging.internal"
      })

    assert cs.valid?
  end

  test "requires machine_id and app_name" do
    cs = MachineFlyDetail.changeset(%{})
    refute cs.valid?
    assert "can't be blank" in errors_on(cs).machine_id
    assert "can't be blank" in errors_on(cs).app_name
  end

  test "enforces unique machine_id", %{machine: machine} do
    attrs = %{machine_id: machine.id, app_name: "app"}
    assert {:ok, _} = attrs |> MachineFlyDetail.changeset() |> Repo.insert()

    assert {:error, cs} = attrs |> MachineFlyDetail.changeset() |> Repo.insert()
    assert "has already been taken" in errors_on(cs).machine_id
  end

  test "enforces unique fly_machine_id when present", %{machine: machine} do
    {:ok, second} =
      %{
        harness_id: harness_fixture(org_fixture()).id,
        adapter: :fly,
        status: :pending
      }
      |> Machine.create_changeset()
      |> Repo.insert()

    assert {:ok, _} =
             %{machine_id: machine.id, app_name: "app", fly_machine_id: "shared"}
             |> MachineFlyDetail.changeset()
             |> Repo.insert()

    assert {:error, cs} =
             %{machine_id: second.id, app_name: "app", fly_machine_id: "shared"}
             |> MachineFlyDetail.changeset()
             |> Repo.insert()

    assert "has already been taken" in errors_on(cs).fly_machine_id
  end

  test "update_changeset patches fly_machine_id, volume_id, region, private_host", %{
    machine: machine
  } do
    {:ok, detail} =
      %{machine_id: machine.id, app_name: "app"}
      |> MachineFlyDetail.changeset()
      |> Repo.insert()

    cs =
      MachineFlyDetail.update_changeset(detail, %{
        fly_machine_id: "new",
        volume_id: "vol",
        fly_region: "ord",
        private_host: "new.vm.app.internal"
      })

    assert cs.valid?
    {:ok, updated} = Repo.update(cs)
    assert updated.fly_machine_id == "new"
    assert updated.fly_region == "ord"
  end
end
