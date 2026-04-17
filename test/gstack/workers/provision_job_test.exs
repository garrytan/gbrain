defmodule GStack.Workers.ProvisionJobTest do
  use GStack.DataCase, async: true
  use Oban.Testing, repo: GStack.Repo

  alias GStack.Infra.Adapters.Stub
  alias GStack.Tenants
  alias GStack.Workers.ProvisionJob
  import GStack.TestHelpers

  setup do
    {:ok, agent} = Stub.start_link()
    Process.put(:stub_agent, agent)
    %{agent: agent}
  end

  defp run(tenant_id) do
    perform_job(ProvisionJob, %{"tenant_id" => tenant_id},
      meta: %{},
      state: "available"
    )
  end

  test "provisions a pending tenant end-to-end", %{agent: agent} do
    tenant = tenant_fixture()
    assert {:ok, %{status: :ready_for_onboarding}} = run(tenant.id)

    reloaded = Tenants.get!(tenant.id)
    assert reloaded.status == :ready_for_onboarding
    assert reloaded.machine_id == "mach-" <> tenant.slug
    assert reloaded.volume_id == "vol-" <> tenant.slug
    assert reloaded.port == 18_042

    calls = Stub.calls(agent)
    assert Enum.any?(calls, &match?({:create_machine, _, _}, &1))
  end

  test "is a no-op when tenant is already ready_for_onboarding" do
    tenant = tenant_fixture(%{status: :ready_for_onboarding})
    assert {:ok, %{id: id}} = run(tenant.id)
    assert id == tenant.id
  end

  test "provision enqueues the job" do
    assert {:ok, tenant} = Tenants.provision(%{slug: "jobqueue", plan_id: "t", region: "local"})

    assert_enqueued(
      worker: ProvisionJob,
      args: %{tenant_id: tenant.id}
    )
  end

  test "multiple runs on same tenant are idempotent", %{agent: _agent} do
    tenant = tenant_fixture()
    assert {:ok, _} = run(tenant.id)
    assert {:ok, %{status: :ready_for_onboarding}} = run(tenant.id)
  end
end
