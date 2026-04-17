defmodule GStack.Workers.TeardownJobTest do
  use GStack.DataCase, async: true
  use Oban.Testing, repo: GStack.Repo

  alias GStack.Infra.Adapters.Stub
  alias GStack.Tenants
  alias GStack.Workers.TeardownJob
  import GStack.TestHelpers

  setup do
    {:ok, agent} = Stub.start_link()
    Process.put(:stub_agent, agent)
    %{agent: agent}
  end

  test "destroys machine, volume, archives tenant", %{agent: agent} do
    tenant = tenant_fixture(%{status: :ready_for_onboarding})

    assert {:ok, archived} =
             perform_job(TeardownJob, %{"tenant_id" => tenant.id},
               meta: %{},
               state: "available"
             )

    assert archived.status == :archived
    assert Tenants.get!(tenant.id).status == :archived

    calls = Stub.calls(agent)
    assert Enum.any?(calls, &match?({:destroy_machine, _}, &1))
    assert Enum.any?(calls, &match?({:destroy_volume, _}, &1))
  end
end
