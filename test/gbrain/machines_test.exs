defmodule GBrain.MachinesTest do
  @moduledoc """
  Facade-level tests for `GBrain.Machines`. The point is to pin that
  application contexts can speak only to this module for compute —
  every call here resolves to the right adapter callback without the
  caller seeing adapter internals.

  HTTP wrappers (`http_get/post/request/stream`) are intentionally
  thin and require a real listener to exercise; they get integration
  coverage in Phase 3 when `Memories` + `Harnesses` migrate to use
  them. The unit tests here cover the lifecycle, status, and adapter-
  wiring concerns.
  """

  use GBrain.DataCase, async: false

  alias GBrain.Infra.Adapters.Stub
  alias GBrain.Machines
  alias GBrain.Machines.Machine

  setup do
    {:ok, agent} = Stub.start_link()
    Process.put(:stub_agent, agent)

    prev = Application.get_env(:gbrain, :machine_adapter)
    Application.put_env(:gbrain, :machine_adapter, Stub)

    # Pre-seed a machine in the stub's agent state so callbacks that
    # `put_in([:machines, id, :status], …)` (start/stop/restart) don't
    # blow up on a nil parent key.
    Agent.update(agent, fn s ->
      put_in(s, [:machines, "mach-1"], %{status: :started, health: :healthy})
    end)

    on_exit(fn ->
      if prev, do: Application.put_env(:gbrain, :machine_adapter, prev)
    end)

    %{agent: agent}
  end

  describe "get_status/1" do
    test "returns :missing when external_id is nil" do
      machine = %Machine{id: 1, external_id: nil}
      assert {:ok, :missing} = Machines.get_status(machine)
    end

    test "threads through to adapter.get_status when external_id is set", %{agent: agent} do
      machine = %Machine{id: 1, external_id: "mach-1"}

      assert {:ok, :started} = Machines.get_status(machine)
      assert Enum.any?(Stub.calls(agent), &match?({:get_status, "mach-1", _}, &1))
    end
  end

  describe "machine_health/1" do
    test "returns :unknown when external_id is nil" do
      machine = %Machine{id: 1, external_id: nil}
      assert {:ok, :unknown} = Machines.machine_health(machine)
    end

    test "delegates to adapter.machine_health when external_id is set", %{agent: agent} do
      machine = %Machine{id: 1, external_id: "mach-1"}
      assert {:ok, _} = Machines.machine_health(machine)
      assert Enum.any?(Stub.calls(agent), &match?({:machine_health, "mach-1", _}, &1))
    end
  end

  describe "start/1, stop/1, restart/1" do
    test "each forwards to the matching adapter callback", %{agent: agent} do
      machine = %Machine{id: 1, external_id: "mach-1"}

      assert :ok = Machines.start(machine)
      assert :ok = Machines.stop(machine)
      assert :ok = Machines.restart(machine)

      calls = Stub.calls(agent)
      assert Enum.any?(calls, &match?({:start_machine, "mach-1", _}, &1))
      assert Enum.any?(calls, &match?({:stop_machine, "mach-1", _}, &1))
      assert Enum.any?(calls, &match?({:restart_machine, "mach-1", _}, &1))
    end
  end

  describe "destroy/1" do
    test "noop when external_id is nil" do
      assert :ok = Machines.destroy(%Machine{id: 1, external_id: nil})
    end
  end

  describe "adapter_request_opts (via http_get error path)" do
    # We can't stand up a real listener inside this unit test, so we
    # don't drive the Req call to completion. The shape that matters
    # here is that http_get reaches `adapter.endpoint/3` with the
    # right name + port — i.e. the facade doesn't quietly skip the
    # adapter and ship a wrong URL.
    test "calls adapter.endpoint with adapter_name + port", %{agent: agent} do
      machine = %Machine{id: 42, external_id: "mach-42"}

      # Will fail to connect (no listener) but should still have
      # recorded the endpoint call against the stub on the way through.
      _ = Machines.http_get(machine, 18_789, "/health", receive_timeout: 50, retry: false)

      assert Enum.any?(
               Stub.calls(agent),
               &match?({:endpoint, "gbrain-machine-42", _, 18_789}, &1)
             )
    end
  end

  describe "recreate/2 — volume preservation contract" do
    # Recreate destroys the existing container and creates a new one
    # against the SAME volume. The audit caught a regression where
    # Fly's destroy_machine deleted the whole app — cascading the
    # volume — which broke every upgrade. This test pins the contract:
    # the adapter call sequence must NOT include `destroy_volume`
    # between the destroy_machine and the create_machine of the
    # successor.
    test "destroys the machine but never the volume between destroy + create",
         %{agent: agent} do
      # Seed a machine that's been provisioned, with a fly_detail row
      # so destroy_targets returns a known volume_id.
      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :running, external_id: "mach-1"})

      _ = Machines.store_external_id(machine, "mach-1")

      spec = %{
        image: "stub-image",
        size: "shared-cpu-1x",
        memory_mb: 256,
        volume_gb: 1,
        env: [],
        health_check_path: "/health"
      }

      machine = GBrain.Repo.get!(GBrain.Machines.Machine, machine.id)
      assert {:ok, %Machine{}} = Machines.recreate(machine, spec)

      calls = Stub.calls(agent)

      destroy_idx = Enum.find_index(calls, &match?({:destroy_machine, _, _}, &1))
      create_idx = Enum.find_index(calls, &match?({:create_machine, _, _}, &1))

      assert is_integer(destroy_idx)
      assert is_integer(create_idx)
      assert create_idx > destroy_idx

      between = Enum.slice(calls, destroy_idx..create_idx)

      refute Enum.any?(between, &match?({:destroy_volume, _, _}, &1)),
             "recreate must preserve the volume — saw destroy_volume between destroy_machine and create_machine"
    end
  end

  describe "provision/2 — orphaned-volume rollback" do
    # If create_machine fails after create_volume succeeds, the volume
    # must NOT be left dangling — every staging tenant accumulates Fly
    # volumes nothing in the DB points at otherwise. Drive a failure
    # by stubbing the adapter's create_machine to error.
    test "rolls back the volume when create_machine fails", %{agent: agent} do
      # The Stub's default create_machine returns {:ok, ...}. To force
      # failure we wrap with a fake adapter via process-dict swap.
      defmodule FailingMachineAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: Stub
        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate destroy_machine(id, opts), to: Stub
        defdelegate start_machine(id, opts), to: Stub
        defdelegate stop_machine(id, opts), to: Stub
        defdelegate restart_machine(id, opts), to: Stub
        defdelegate get_status(id, opts), to: Stub
        defdelegate machine_health(id, opts), to: Stub
        defdelegate endpoint(name, opts, port), to: Stub
        defdelegate exec(id, cmd, opts), to: Stub
        defdelegate inspect_machine(id, opts), to: Stub
        defdelegate list_org_apps(), to: Stub
        defdelegate audit_drift(ids), to: Stub
        def create_machine(_name, _opts), do: {:error, :stubbed_failure}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, FailingMachineAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      {:ok, machine} = Machines.create(%{adapter: :docker, status: :pending})

      spec = %{
        image: "stub-image",
        size: "shared-cpu-1x",
        memory_mb: 256,
        volume_gb: 1,
        env: [],
        health_check_path: "/health"
      }

      assert {:error, :stubbed_failure} = Machines.provision(machine, spec)

      calls = Stub.calls(agent)
      assert Enum.any?(calls, &match?({:create_volume, _, _}, &1))

      assert Enum.any?(calls, &match?({:destroy_volume, _, _}, &1)),
             "create_machine failure must trigger destroy_volume rollback"
    end
  end

  describe "audit_drift/0 + reconcile_orphans/0" do
    test "audit_drift delegates to the adapter with the current known machine ids" do
      {:ok, m1} = Machines.create(%{adapter: :docker, status: :pending})
      {:ok, m2} = Machines.create(%{adapter: :docker, status: :pending})

      # The Stub adapter returns :not_applicable regardless; we just
      # want to verify the call was dispatched + ids were collected
      # without crashing on the empty-machines edge case.
      assert {:ok, :not_applicable} = Machines.audit_drift()

      # Both machines actually landed in the DB.
      assert GBrain.Repo.get(Machine, m1.id)
      assert GBrain.Repo.get(Machine, m2.id)
    end

    test "reconcile_orphans returns [] when audit_drift is :not_applicable (Docker)" do
      assert {:ok, []} = Machines.reconcile_orphans()
    end

    test "reconcile_orphans returns [] when there are no orphans" do
      # We have to use a non-stub adapter that returns a drift map for
      # this to exercise the orphans-empty path; pin via a tiny inline
      # adapter that returns the drift shape.
      defmodule NoOrphansAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate destroy_machine(id, opts), to: Stub
        defdelegate start_machine(id, opts), to: Stub
        defdelegate stop_machine(id, opts), to: Stub
        defdelegate restart_machine(id, opts), to: Stub
        defdelegate get_status(id, opts), to: Stub
        defdelegate machine_health(id, opts), to: Stub
        defdelegate endpoint(name, opts, port), to: Stub
        defdelegate exec(id, cmd, opts), to: Stub
        defdelegate inspect_machine(id, opts), to: Stub
        defdelegate list_org_apps(), to: Stub
        def audit_drift(_), do: {:ok, %{orphans: [], missing: [], unknown: []}}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, NoOrphansAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      assert {:ok, []} = Machines.reconcile_orphans()
    end
  end

  describe "tenant env allow-list" do
    # These tests pin the contract between mothership and tenant. The
    # allow-list is the chokepoint that keeps real provider keys, Fly
    # tokens, etc. out of tenant containers. If a refactor needs to
    # change this set, both the allow-list and these tests update
    # together — that's the intended security-review event.

    test "validate_tenant_env! accepts every key in the published allow-list" do
      env = Enum.map(Machines.tenant_env_allowlist(), &{&1, "value"})
      assert :ok = Machines.validate_tenant_env!(env)
    end

    test "validate_tenant_env! raises ArgumentError for unknown keys" do
      assert_raise ArgumentError, ~r/tenant env rejected by allowlist.*FLY_ACCESS_TOKEN/, fn ->
        Machines.validate_tenant_env!([{"FLY_ACCESS_TOKEN", "FlyV1 fm2_..."}])
      end
    end

    test "validate_tenant_env! raises for malformed entries" do
      assert_raise ArgumentError, ~r/must be \{String\.t/, fn ->
        Machines.validate_tenant_env!([{:atom_key, "value"}])
      end
    end

    test "allow-list does not contain any high-stakes mothership-only secrets" do
      forbidden = ~w(
        FLY_ACCESS_TOKEN FLY_API_TOKEN
        CREDENTIALS_KEY GBRAIN_TARGET_KEY
        DATABASE_URL SECRET_KEY_BASE
        STRIPE_SECRET_KEY GOOGLE_OAUTH_CLIENT_SECRET
        CLOAK_KEY
      )

      for key <- forbidden do
        refute MapSet.member?(Machines.tenant_env_allowlist(), key),
               "high-stakes secret #{key} must never be on the tenant allow-list"
      end
    end

    test "provision/2 rejects a spec carrying a non-allowed env key", %{agent: _agent} do
      {:ok, machine} = Machines.create(%{adapter: :docker, status: :pending})

      bad_spec = %{
        image: "stub/image:latest",
        size: "shared-cpu-1x",
        memory_mb: 256,
        volume_gb: 1,
        env: [{"FLY_ACCESS_TOKEN", "FlyV1 fm2_..."}],
        health_check_path: "/health"
      }

      assert_raise ArgumentError, ~r/tenant env rejected by allowlist.*FLY_ACCESS_TOKEN/, fn ->
        Machines.provision(machine, bad_spec)
      end
    end

    test "recreate/2 rejects a spec carrying a non-allowed env key", %{agent: _agent} do
      {:ok, machine} =
        Machines.create(%{
          adapter: :docker,
          status: :running,
          external_id: "stub-ext-9999",
          image_ref: "stub/image:old"
        })

      bad_spec = %{
        image: "stub/image:new",
        size: "shared-cpu-1x",
        memory_mb: 256,
        volume_gb: 1,
        env: [{"STRIPE_SECRET_KEY", "sk_live_..."}],
        health_check_path: "/health"
      }

      assert_raise ArgumentError, ~r/STRIPE_SECRET_KEY/, fn ->
        Machines.recreate(machine, bad_spec)
      end
    end
  end
end
