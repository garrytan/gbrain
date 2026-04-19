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

  describe "ANTHROPIC_API_KEY forwarding" do
    defp env_for_last_create_machine(agent) do
      {:create_machine, _slug, opts} =
        agent
        |> Stub.calls()
        |> Enum.find(&match?({:create_machine, _, _}, &1))

      Keyword.get(opts, :env, [])
    end

    test "forwards ANTHROPIC_API_KEY from host env to tenant container", %{agent: agent} do
      System.put_env("ANTHROPIC_API_KEY", "sk-ant-test-key")
      on_exit(fn -> System.delete_env("ANTHROPIC_API_KEY") end)

      tenant = tenant_fixture()
      assert {:ok, _} = run(tenant.id)

      env = env_for_last_create_machine(agent)
      assert {"ANTHROPIC_API_KEY", "sk-ant-test-key"} in env
    end

    test "omits ANTHROPIC_API_KEY when the host env var is unset", %{agent: agent} do
      System.delete_env("ANTHROPIC_API_KEY")

      tenant = tenant_fixture()
      assert {:ok, _} = run(tenant.id)

      env = env_for_last_create_machine(agent)
      refute Enum.any?(env, fn {k, _v} -> k == "ANTHROPIC_API_KEY" end)
    end

    test "omits ANTHROPIC_API_KEY when the host env var is empty", %{agent: agent} do
      System.put_env("ANTHROPIC_API_KEY", "")
      on_exit(fn -> System.delete_env("ANTHROPIC_API_KEY") end)

      tenant = tenant_fixture()
      assert {:ok, _} = run(tenant.id)

      env = env_for_last_create_machine(agent)
      refute Enum.any?(env, fn {k, _v} -> k == "ANTHROPIC_API_KEY" end)
    end
  end
end
