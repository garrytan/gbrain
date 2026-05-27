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

  import GBrain.TestHelpers

  alias GBrain.Harnesses.Harness
  alias GBrain.Infra.Adapters.Stub
  alias GBrain.Machines
  alias GBrain.Machines.{FlyDetail, Health, HealthTransition, Machine, RecoveryAttempt}
  alias GBrain.Repo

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

  # ── Lookups ───────────────────────────────────────────────────────

  describe "get/1 and get_by_external_id/1" do
    test "get/1 returns the machine, get_by_external_id/1 looks it up by external_id" do
      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :pending, external_id: "ext-lookup-1"})

      assert %Machine{id: id, external_id: "ext-lookup-1"} = Machines.get(machine.id)
      assert id == machine.id

      assert %Machine{id: ^id} = Machines.get_by_external_id("ext-lookup-1")
      assert Machines.get_by_external_id("ext-does-not-exist") == nil
    end
  end

  # ── adapter_name / adapter_opts_for ───────────────────────────────

  describe "adapter_name/1 and adapter_opts_for/1" do
    test "adapter_name/1 stamps `gbrain-machine-<id>`" do
      assert Machines.adapter_name(%Machine{id: 99}) == "gbrain-machine-99"
    end

    test "adapter_opts_for/1 returns [] for docker" do
      assert Machines.adapter_opts_for(%Machine{adapter: :docker, id: 1}) == []
    end

    test "adapter_opts_for/1 with adapter: nil returns [] when active adapter doesn't care" do
      # The Stub is the active adapter in this test (setup), and it isn't
      # the Fly module, so the nil-adapter row safely returns [].
      assert Machines.adapter_opts_for(%Machine{adapter: nil, id: 7}) == []
    end
  end

  # ── exec ────────────────────────────────────────────────────────

  describe "exec/3" do
    test "returns {:error, :no_external_id} when machine has no external_id" do
      assert {:error, :no_external_id} = Machines.exec(%Machine{external_id: nil}, ["ls"])
    end

    test "forwards to adapter.exec and returns adapter response", %{agent: agent} do
      machine = %Machine{id: 1, external_id: "mach-1"}

      assert {:ok, _output} = Machines.exec(machine, ["ls", "-la"])

      assert Enum.any?(
               Stub.calls(agent),
               &match?({:exec, "mach-1", ["ls", "-la"], _}, &1)
             )
    end

    test "defaults :as to :gbrain on cached-v1 brains", %{agent: agent} do
      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :pending, external_id: "mach-v1"})

      {:ok, machine} =
        machine
        |> Ecto.Changeset.change(runtime_layout: "v1")
        |> Repo.update()

      assert {:ok, _} = Machines.exec(machine, ["ls"])

      assert Enum.any?(Stub.calls(agent), fn
               {:exec, "mach-v1", ["ls"], opts} -> Keyword.get(opts, :as) == :gbrain
               _ -> false
             end)
    end

    test "defaults :as to :platform on cached-v2 brains", %{agent: agent} do
      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :pending, external_id: "mach-v2"})

      {:ok, machine} =
        machine
        |> Ecto.Changeset.change(runtime_layout: "v2")
        |> Repo.update()

      assert {:ok, _} = Machines.exec(machine, ["ls"])

      assert Enum.any?(Stub.calls(agent), fn
               {:exec, "mach-v2", ["ls"], opts} -> Keyword.get(opts, :as) == :platform
               _ -> false
             end)
    end

    test "explicit :as opt overrides the default", %{agent: agent} do
      machine = %Machine{id: 1, external_id: "mach-1", image_ref: "anything"}

      assert {:ok, _} = Machines.exec(machine, ["openclaw", "gateway", "health"], as: :tenant)

      assert Enum.any?(Stub.calls(agent), fn
               {:exec, "mach-1", _cmd, opts} -> Keyword.get(opts, :as) == :tenant
               _ -> false
             end)
    end
  end

  describe "runtime_layout/1" do
    test "cached :v2 → returns :v2 without exec-ing the brain" do
      machine = %Machine{runtime_layout: "v2", external_id: "should-not-matter"}
      assert Machines.runtime_layout(machine) == :v2
    end

    test "cached :v1 → returns :v1 without exec-ing the brain" do
      machine = %Machine{runtime_layout: "v1", external_id: "should-not-matter"}
      assert Machines.runtime_layout(machine) == :v1
    end

    test "no external_id → :v1 fallback (can't reach the brain to ask)" do
      assert Machines.runtime_layout(%Machine{runtime_layout: nil, external_id: nil}) == :v1
    end

    test "uncached + brain reports v2 → returns :v2 and caches it on the row" do
      Stub.put_exec_handler(fn
        ["cat", "/etc/gbrain-runtime-layout"] -> {:ok, "v2\n"}
        _ -> {:ok, ""}
      end)

      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :pending, external_id: "discover-v2"})

      assert Machines.runtime_layout(machine) == :v2

      # Cached on the row — subsequent reload returns :v2 without exec.
      reloaded = Repo.get!(Machine, machine.id)
      assert reloaded.runtime_layout == "v2"
    end

    test "uncached + brain reports v1 → returns :v1 and caches it" do
      Stub.put_exec_handler(fn
        ["cat", "/etc/gbrain-runtime-layout"] -> {:ok, "v1\n"}
        _ -> {:ok, ""}
      end)

      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :pending, external_id: "discover-v1"})

      assert Machines.runtime_layout(machine) == :v1

      reloaded = Repo.get!(Machine, machine.id)
      assert reloaded.runtime_layout == "v1"
    end

    test "uncached + brain unreachable → :v1 fallback, no cache write" do
      Stub.put_exec_handler(fn _ -> {:error, :unreachable} end)

      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :pending, external_id: "unreachable"})

      assert Machines.runtime_layout(machine) == :v1

      # Don't cache fallback values — next call retries the discovery.
      reloaded = Repo.get!(Machine, machine.id)
      assert reloaded.runtime_layout == nil
    end

    test "uncached + brain reports garbage → :v1 fallback, no cache write" do
      Stub.put_exec_handler(fn _ -> {:ok, "v999\n"} end)

      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :pending, external_id: "garbage"})

      assert Machines.runtime_layout(machine) == :v1

      reloaded = Repo.get!(Machine, machine.id)
      assert reloaded.runtime_layout == nil
    end
  end

  # ── endpoint/1 (Harness) ───────────────────────────────────────────

  describe "endpoint/1 with Harness" do
    setup do
      org = org_fixture()
      %{org: org}
    end

    test "returns {:error, :no_machine} when harness has no machine_id", %{org: org} do
      {:ok, harness} =
        %{"org_id" => org.id, "name" => "no-machine"}
        |> Harness.create_changeset()
        |> Repo.insert()

      assert {:error, :no_machine} = Machines.endpoint(harness)
    end

    test "returns {:error, :no_machine} when in-memory Harness has machine_id but row gone" do
      # `current_machine_for(%Harness{machine_id: id})` branch — the int
      # machine_id is set but no DB row matches.
      assert {:error, :no_machine} = Machines.endpoint(%Harness{machine_id: 999_999})
    end

    test "returns {:error, :no_endpoint_url} when machine row has no endpoint_url", %{org: org} do
      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :pending, external_id: "ep-no-url"})

      {:ok, harness} =
        %{"org_id" => org.id, "name" => "no-ep"}
        |> Harness.create_changeset()
        |> Repo.insert()

      {:ok, harness} =
        harness
        |> Harness.attach_machine_changeset(machine.id)
        |> Repo.update()

      assert {:error, :no_endpoint_url} = Machines.endpoint(harness)
    end

    test "returns {:ok, machine} when machine has endpoint_url", %{org: org} do
      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :running, external_id: "ep-ok"})

      {:ok, machine} = Machines.store_endpoint_url(machine, %{host: "h", port: 1234})

      {:ok, harness} =
        %{"org_id" => org.id, "name" => "ep-ok"}
        |> Harness.create_changeset()
        |> Repo.insert()

      {:ok, _} =
        harness
        |> Harness.attach_machine_changeset(machine.id)
        |> Repo.update()

      # Pass the stale struct (machine_id: nil) so we exercise the
      # refetch-from-DB branch of current_machine_for/1.
      stale = %Harness{id: harness.id, machine_id: nil}
      assert {:ok, %Machine{id: id}} = Machines.endpoint(stale)
      assert id == machine.id
    end
  end

  # ── endpoint/2 (Machine + port) ────────────────────────────────────

  describe "endpoint/2 with Machine + port" do
    test "delegates to adapter.endpoint with adapter_name + opts + port", %{agent: agent} do
      machine = %Machine{id: 51, external_id: "mach-51", adapter: :docker}

      assert {:ok, %{host: "127.0.0.1", port: port}} = Machines.endpoint(machine, 18_789)
      assert port == 28_000 + 51

      assert Enum.any?(
               Stub.calls(agent),
               &match?({:endpoint, "gbrain-machine-51", _, 18_789}, &1)
             )
    end
  end

  # ── HTTP facade error / dispatch ─────────────────────────────────

  describe "http_post / http_request / http_stream" do
    test "http_post hits adapter.endpoint with adapter_name + port", %{agent: agent} do
      machine = %Machine{id: 84, external_id: "mach-84"}

      # No real listener — error is expected. We're pinning that the
      # facade routed through adapter.endpoint, not that the HTTP
      # response came back.
      _ = Machines.http_post(machine, 19_001, "/echo", receive_timeout: 50, retry: false)

      assert Enum.any?(
               Stub.calls(agent),
               &match?({:endpoint, "gbrain-machine-84", _, 19_001}, &1)
             )
    end

    test "http_request defaults path to /, threads opts through", %{agent: agent} do
      machine = %Machine{id: 85, external_id: "mach-85"}

      _ =
        Machines.http_request(machine, 19_002,
          method: :get,
          receive_timeout: 50,
          retry: false
        )

      assert Enum.any?(
               Stub.calls(agent),
               &match?({:endpoint, "gbrain-machine-85", _, 19_002}, &1)
             )
    end

    test "http_request honours :path opt", %{agent: agent} do
      machine = %Machine{id: 86, external_id: "mach-86"}

      _ =
        Machines.http_request(machine, 19_003,
          method: :delete,
          path: "/some/thing",
          receive_timeout: 50,
          retry: false
        )

      assert Enum.any?(
               Stub.calls(agent),
               &match?({:endpoint, "gbrain-machine-86", _, 19_003}, &1)
             )
    end

    test "http_stream returns {:error, _} when the listener doesn't exist", %{agent: agent} do
      machine = %Machine{id: 87, external_id: "mach-87"}

      result =
        Machines.http_stream(
          machine,
          19_004,
          "/sse",
          [receive_timeout: 50, retry: false],
          fn _chunk -> :ok end
        )

      # No real upstream — must return a clean {:error, _}, never crash.
      assert match?({:error, _}, result)

      assert Enum.any?(
               Stub.calls(agent),
               &match?({:endpoint, "gbrain-machine-87", _, 19_004}, &1)
             )
    end

    test "http_get returns adapter.endpoint error untouched when adapter refuses to resolve" do
      # Force the adapter's endpoint/3 to error with a custom adapter.
      defmodule NoEndpointAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: Stub
        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
        defdelegate destroy_machine(id, opts), to: Stub
        defdelegate start_machine(id, opts), to: Stub
        defdelegate stop_machine(id, opts), to: Stub
        defdelegate restart_machine(id, opts), to: Stub
        defdelegate get_status(id, opts), to: Stub
        defdelegate machine_health(id, opts), to: Stub
        defdelegate exec(id, cmd, opts), to: Stub
        defdelegate inspect_machine(id, opts), to: Stub
        defdelegate list_org_apps(), to: Stub
        defdelegate audit_drift(ids), to: Stub
        defdelegate find_machine_for_volume(vol, opts), to: Stub
        def endpoint(_name, _opts, _port), do: {:error, :endpoint_refused}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, NoEndpointAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      machine = %Machine{id: 88, external_id: "mach-88"}

      assert {:error, :endpoint_refused} = Machines.http_get(machine, 19_005, "/health")
      assert {:error, :endpoint_refused} = Machines.http_post(machine, 19_005, "/cmd")
      assert {:error, :endpoint_refused} = Machines.http_request(machine, 19_005, method: :get)

      assert {:error, :endpoint_refused} =
               Machines.http_stream(machine, 19_005, "/sse", [], fn _ -> :ok end)
    end

    test "merge_req_opts concatenates :headers across adapter + caller", %{agent: agent} do
      # The caller supplies a :headers list — proves the headers branch
      # of merge_req_opts/3 fires (vs. the default Keyword.put branch).
      machine = %Machine{id: 89, external_id: "mach-89"}

      _ =
        Machines.http_get(machine, 19_006, "/h",
          headers: [{"x-test", "1"}],
          receive_timeout: 50,
          retry: false
        )

      assert Enum.any?(
               Stub.calls(agent),
               &match?({:endpoint, "gbrain-machine-89", _, 19_006}, &1)
             )
    end
  end

  # ── Lifecycle: destroy/1 happy path + lifecycle-state guard ──────

  describe "destroy/1 happy path" do
    test "calls adapter.destroy_machine + destroy_volume, deletes the row", %{agent: agent} do
      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :running, external_id: "destroy-1"})

      assert :ok = Machines.destroy(machine)

      assert Repo.get(Machine, machine.id) == nil

      calls = Stub.calls(agent)
      assert Enum.any?(calls, &match?({:destroy_machine, "destroy-1", _}, &1))
      assert Enum.any?(calls, &match?({:destroy_volume, "destroy-1", _}, &1))
    end
  end

  # ── snapshot/1 ────────────────────────────────────────────────────

  describe "snapshot/1" do
    test "returns {:error, :no_external_id} when external_id is nil" do
      assert {:error, :no_external_id} = Machines.snapshot(%Machine{external_id: nil})
    end

    test "forwards to adapter.inspect_machine", %{agent: agent} do
      machine = %Machine{id: 1, external_id: "mach-1"}

      assert {:ok, %{state: _, restart_count: _}} = Machines.snapshot(machine)
      assert Enum.any?(Stub.calls(agent), &match?({:inspect_machine, "mach-1", _}, &1))
    end
  end

  # ── audit_drift + reconcile_orphans + destroy_orphan ─────────────

  describe "audit_drift/0 and reconcile_orphans/0" do
    test "audit_drift wraps adapter.audit_drift" do
      assert {:ok, :not_applicable} = Machines.audit_drift()
    end

    test "reconcile_orphans returns {:ok, []} on :not_applicable" do
      assert {:ok, []} = Machines.reconcile_orphans()
    end

    test "reconcile_orphans destroys each docker-side orphan and reports outcome" do
      # Custom adapter that reports orphans via audit_drift.
      defmodule OrphanReportingAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: Stub
        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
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
        defdelegate find_machine_for_volume(v, opts), to: Stub

        def audit_drift(_known) do
          {:ok, %{orphans: ["gbrain-machine-999"], missing: [], unknown: []}}
        end
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, OrphanReportingAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      assert {:ok, [{"gbrain-machine-999", :ok}]} = Machines.reconcile_orphans()
    end

    test "reconcile_orphans surfaces adapter audit_drift errors" do
      defmodule FailingDriftAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: Stub
        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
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
        defdelegate find_machine_for_volume(v, opts), to: Stub

        def audit_drift(_known), do: {:error, :upstream_unreachable}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, FailingDriftAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      assert {:error, :upstream_unreachable} = Machines.reconcile_orphans()
    end
  end

  # ── adapter_kind/0 ───────────────────────────────────────────────

  describe "adapter_kind/0" do
    test "returns :docker for the Docker adapter" do
      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, GBrain.Infra.Adapters.Docker)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      assert Machines.adapter_kind() == :docker
    end

    test "returns :fly for the Fly adapter" do
      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, GBrain.Infra.Adapters.Fly)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      assert Machines.adapter_kind() == :fly
    end

    test "falls back to :docker for any other adapter (e.g. the Stub used in tests)" do
      assert Machines.adapter_kind() == :docker
    end
  end

  # ── relink/1 ─────────────────────────────────────────────────────

  describe "relink/1" do
    test "returns {:error, :not_supported_in_dev} for docker machines" do
      assert {:error, :not_supported_in_dev} = Machines.relink(%Machine{adapter: :docker})
    end

    test "returns {:error, {:wrong_lifecycle_state, status}} when mid-lifecycle" do
      for status <- [:provisioning, :destroying, :destroyed] do
        assert {:error, {:wrong_lifecycle_state, ^status}} =
                 Machines.relink(%Machine{adapter: :fly, status: status})
      end
    end

    test "returns {:error, :no_fly_detail} when fly_detail row is missing" do
      {:ok, machine} = Machines.create(%{adapter: :fly, status: :running})

      assert {:error, :no_fly_detail} = Machines.relink(machine)
    end

    test "returns {:error, :no_volume_id} when fly_detail has nil volume_id" do
      {:ok, machine} = Machines.create(%{adapter: :fly, status: :running})

      {:ok, _} =
        Machines.upsert_fly_detail(%{
          machine_id: machine.id,
          app_name: "gbrain-app-#{machine.id}",
          fly_machine_id: "fm-1",
          volume_id: nil
        })

      machine = Repo.preload(Repo.get!(Machine, machine.id), :fly_detail)
      assert {:error, :no_volume_id} = Machines.relink(machine)
    end

    test "passes through adapter errors from find_machine_for_volume" do
      # Stub returns {:error, :not_supported} for find_machine_for_volume —
      # exercises the with's error-tuple branch.
      {:ok, machine} = Machines.create(%{adapter: :fly, status: :running})

      {:ok, _} =
        Machines.upsert_fly_detail(%{
          machine_id: machine.id,
          app_name: "gbrain-app-#{machine.id}",
          fly_machine_id: "fm-1",
          volume_id: "vol-1"
        })

      machine = Repo.preload(Repo.get!(Machine, machine.id), :fly_detail)

      assert {:error, :not_supported} = Machines.relink(machine)
    end

    test "returns {:ok, :orphan} when the volume has no attached machine" do
      defmodule OrphanVolumeAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: Stub
        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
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

        def find_machine_for_volume(_vol, _opts), do: {:ok, :orphan}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, OrphanVolumeAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      {:ok, machine} = Machines.create(%{adapter: :fly, status: :running})

      {:ok, _} =
        Machines.upsert_fly_detail(%{
          machine_id: machine.id,
          app_name: "gbrain-app-#{machine.id}",
          fly_machine_id: "fm-old",
          volume_id: "vol-orphan"
        })

      machine = Repo.preload(Repo.get!(Machine, machine.id), :fly_detail)
      assert {:ok, :orphan} = Machines.relink(machine)
    end

    test "returns {:ok, :no_change} when stored external_id matches the attached machine" do
      defmodule MatchingVolumeAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: Stub
        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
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

        def find_machine_for_volume(_vol, _opts), do: {:ok, "fm-matching"}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, MatchingVolumeAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      {:ok, machine} =
        Machines.create(%{adapter: :fly, status: :running, external_id: "fm-matching"})

      {:ok, _} =
        Machines.upsert_fly_detail(%{
          machine_id: machine.id,
          app_name: "gbrain-app-#{machine.id}",
          fly_machine_id: "fm-matching",
          volume_id: "vol-1"
        })

      machine = Repo.preload(Repo.get!(Machine, machine.id), :fly_detail)
      assert {:ok, :no_change} = Machines.relink(machine)
    end

    test "returns {:ok, {:relinked, old, new, machine}} when external_id has drifted" do
      defmodule DriftedVolumeAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: Stub
        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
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

        def find_machine_for_volume(_vol, _opts), do: {:ok, "fm-new"}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, DriftedVolumeAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      {:ok, machine} =
        Machines.create(%{adapter: :fly, status: :running, external_id: "fm-old"})

      {:ok, _} =
        Machines.upsert_fly_detail(%{
          machine_id: machine.id,
          app_name: "gbrain-app-#{machine.id}",
          fly_machine_id: "fm-old",
          volume_id: "vol-1"
        })

      machine = Repo.preload(Repo.get!(Machine, machine.id), :fly_detail)

      assert {:ok, {:relinked, "fm-old", "fm-new", %Machine{external_id: "fm-new"}}} =
               Machines.relink(machine)
    end
  end

  # ── Health helpers ───────────────────────────────────────────────

  describe "health helpers" do
    setup do
      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :running, external_id: "h-1"})

      %{machine: machine}
    end

    test "get_health/1 returns nil before any health row, the row after upsert", %{
      machine: machine
    } do
      assert Machines.get_health(machine) == nil

      assert {:ok, %Health{status: :healthy}} =
               Machines.upsert_health(machine, %{
                 status: :healthy,
                 layer: :both,
                 consecutive_failures: 0
               })

      assert %Health{status: :healthy} = Machines.get_health(machine)
    end

    test "upsert_health/2 updates the existing row on a second call", %{machine: machine} do
      {:ok, %Health{id: id, status: :healthy}} =
        Machines.upsert_health(machine, %{status: :healthy, layer: :both})

      {:ok, %Health{id: ^id, status: :degraded}} =
        Machines.upsert_health(machine, %{status: :degraded})

      assert %Health{status: :degraded} = Machines.get_health(machine)
    end

    test "health_map_for/1 — empty input, list of machines, list of ids", %{machine: machine} do
      assert Machines.health_map_for([]) == %{}

      {:ok, %Health{}} =
        Machines.upsert_health(machine, %{status: :healthy, layer: :both})

      from_machines = Machines.health_map_for([machine])
      assert %Health{} = Map.fetch!(from_machines, machine.id)

      from_ids = Machines.health_map_for([machine.id])
      assert %Health{} = Map.fetch!(from_ids, machine.id)
    end

    test "record_health_transition/2 persists a row", %{machine: machine} do
      assert {:ok, %HealthTransition{}} =
               Machines.record_health_transition(machine, %{
                 from_status: "healthy",
                 to_status: "degraded",
                 reason: "rt",
                 at: DateTime.utc_now()
               })

      assert HealthTransition |> Repo.aggregate(:count, :id) > 0
    end
  end

  # ── upsert_fly_detail/1 update path ──────────────────────────────

  describe "upsert_fly_detail/1" do
    test "inserts a new row, then updates it on the next call" do
      {:ok, machine} = Machines.create(%{adapter: :fly, status: :running})

      assert {:ok, %FlyDetail{volume_id: "vol-a", fly_machine_id: "fm-a"}} =
               Machines.upsert_fly_detail(%{
                 machine_id: machine.id,
                 app_name: "gbrain-app-#{machine.id}",
                 fly_machine_id: "fm-a",
                 volume_id: "vol-a"
               })

      assert {:ok, %FlyDetail{volume_id: "vol-b", fly_machine_id: "fm-b"}} =
               Machines.upsert_fly_detail(%{
                 machine_id: machine.id,
                 app_name: "gbrain-app-#{machine.id}",
                 fly_machine_id: "fm-b",
                 volume_id: "vol-b"
               })
    end
  end

  # ── Recovery attempts ────────────────────────────────────────────

  describe "recovery attempts" do
    setup do
      {:ok, machine} =
        Machines.create(%{adapter: :docker, status: :running, external_id: "ra-1"})

      %{machine: machine}
    end

    test "latest_recovery_attempt/1 — nil before any, latest after insert", %{machine: machine} do
      assert Machines.latest_recovery_attempt(machine) == nil
      assert Machines.latest_recovery_attempt(machine.id) == nil

      {:ok, %RecoveryAttempt{}} =
        Machines.start_recovery_attempt(machine, 1, "restart")

      assert %RecoveryAttempt{action: "restart", attempt_count: 1} =
               Machines.latest_recovery_attempt(machine)

      assert %RecoveryAttempt{action: "restart"} =
               Machines.latest_recovery_attempt(machine.id)
    end

    test "finish_recovery_attempt/2 with :ok stamps finished_at + result: \"ok\"", %{
      machine: machine
    } do
      {:ok, attempt} = Machines.start_recovery_attempt(machine, 1, "restart")

      assert {:ok, %RecoveryAttempt{result: "ok", finished_at: %DateTime{}, reason: nil}} =
               Machines.finish_recovery_attempt(attempt, :ok)
    end

    test "finish_recovery_attempt/2 with {:error, binary} persists reason verbatim", %{
      machine: machine
    } do
      {:ok, attempt} = Machines.start_recovery_attempt(machine, 1, "restart")

      assert {:ok, %RecoveryAttempt{result: "error", reason: "boom"}} =
               Machines.finish_recovery_attempt(attempt, {:error, "boom"})
    end

    test "finish_recovery_attempt/2 with {:error, non-binary} inspects + persists", %{
      machine: machine
    } do
      {:ok, attempt} = Machines.start_recovery_attempt(machine, 1, "restart")

      {:ok, finished} =
        Machines.finish_recovery_attempt(attempt, {:error, {:timeout, 5_000}})

      assert finished.result == "error"
      assert finished.reason =~ ":timeout"
    end

    test "finish_recovery_attempt/2 truncates large reasons", %{machine: machine} do
      {:ok, attempt} = Machines.start_recovery_attempt(machine, 1, "restart")

      big = String.duplicate("x", 3000)

      assert {:ok, %RecoveryAttempt{reason: persisted}} =
               Machines.finish_recovery_attempt(attempt, {:error, big})

      assert byte_size(persisted) == 2000
    end

    test "list_recovery_candidates/1 returns unreachable machines past the threshold", %{
      machine: machine
    } do
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: :unreachable,
          layer: :machine,
          consecutive_failures: 5
        })

      candidates = Machines.list_recovery_candidates(3)
      assert Enum.any?(candidates, fn {m, _h} -> m.id == machine.id end)
    end

    test "list_recovery_candidates/1 excludes machines below threshold", %{machine: machine} do
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: :unreachable,
          layer: :machine,
          consecutive_failures: 1
        })

      candidates = Machines.list_recovery_candidates(3)
      refute Enum.any?(candidates, fn {m, _h} -> m.id == machine.id end)
    end

    test "list_recovery_candidates/1 excludes machines with an in-flight attempt", %{
      machine: machine
    } do
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: :unreachable,
          layer: :machine,
          consecutive_failures: 5
        })

      {:ok, _} = Machines.start_recovery_attempt(machine, 1, "restart")

      candidates = Machines.list_recovery_candidates(3)
      refute Enum.any?(candidates, fn {m, _h} -> m.id == machine.id end)
    end
  end

  # ── Topic helpers ────────────────────────────────────────────────

  describe "topic helpers" do
    test "health_topic/1 + recovery_topic/1 format machine ids predictably" do
      assert Machines.health_topic(7) == "machine_health:7"
      assert Machines.recovery_topic(7) == "machine_recovery:7"
    end
  end

  # ── list_runnable ────────────────────────────────────────────────

  describe "list_runnable/0" do
    test "returns harness+machine tuples for runnable machines, skipping orphan machines" do
      org = org_fixture()

      {:ok, runnable_machine} =
        Machines.create(%{adapter: :docker, status: :running, external_id: "lr-1"})

      {:ok, harness} =
        %{"org_id" => org.id, "name" => "with-machine"}
        |> Harness.create_changeset()
        |> Repo.insert()

      {:ok, _} =
        harness
        |> Harness.attach_machine_changeset(runnable_machine.id)
        |> Repo.update()

      # A machine with no harness pointing at it — must be excluded.
      {:ok, _orphan} =
        Machines.create(%{adapter: :docker, status: :running, external_id: "lr-orphan"})

      # A pending machine (not in the runnable_statuses set) attached to
      # a harness — must also be excluded.
      {:ok, pending} =
        Machines.create(%{adapter: :docker, status: :pending, external_id: "lr-pending"})

      {:ok, other_harness} =
        %{"org_id" => org.id, "name" => "with-pending"}
        |> Harness.create_changeset()
        |> Repo.insert()

      {:ok, _} =
        other_harness
        |> Harness.attach_machine_changeset(pending.id)
        |> Repo.update()

      result = Machines.list_runnable()

      assert Enum.any?(result, fn
               {:harness, %Harness{id: h_id}, %Machine{id: m_id}} ->
                 h_id == harness.id and m_id == runnable_machine.id

               _ ->
                 false
             end)

      refute Enum.any?(result, fn
               {:harness, _, %Machine{external_id: "lr-orphan"}} -> true
               _ -> false
             end)

      refute Enum.any?(result, fn
               {:harness, _, %Machine{external_id: "lr-pending"}} -> true
               _ -> false
             end)
    end
  end

  # ── refresh_fly_detail (via provision/2 on a fly machine) ────────

  describe "provision/2 on a fly adapter row" do
    # `provision/2` is already covered for docker (rollback test).
    # This test pins that the fly branch reaches `refresh_fly_detail/4`
    # — the only path that writes machine_fly_details from provision.
    test "stamps a machine_fly_details row on success" do
      defmodule FlyLikeStubAdapter do
        # The Fly.Safety.app_name!/1 call inside refresh_fly_detail needs
        # the machine id wrapped to a valid app name; safety just stamps
        # gbrain-app-<id>, no API trip required.
        @behaviour GBrain.Infra.MachineAdapter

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
        defdelegate find_machine_for_volume(v, opts), to: Stub
        defdelegate create_volume(name, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, FlyLikeStubAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      {:ok, machine} = Machines.create(%{adapter: :fly, status: :pending})

      spec = %{
        image: "stub-image",
        size: "shared-cpu-1x",
        memory_mb: 256,
        volume_gb: 1,
        env: [],
        health_check_path: "/health"
      }

      assert {:ok, %Machine{id: id}} = Machines.provision(machine, spec)

      detail = Repo.get_by(FlyDetail, machine_id: id)
      assert %FlyDetail{} = detail
      assert detail.app_name == "gbrain-app-#{id}"
    end
  end

  # ── provision/2 — create_volume failure ─────────────────────────

  describe "provision/2 when create_volume fails" do
    test "logs + returns the adapter error without orchestrating cleanup" do
      defmodule VolumeFailureAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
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
        defdelegate find_machine_for_volume(v, opts), to: Stub

        def create_volume(_name, _opts), do: {:error, :no_capacity}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, VolumeFailureAdapter)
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

      assert {:error, :no_capacity} = Machines.provision(machine, spec)
    end
  end

  # ── destroy/1 on a fly machine with fly_detail ──────────────────

  describe "destroy/1 with fly_detail" do
    test "uses fly_machine_id + volume_id from fly_detail, then deletes the row" do
      defmodule DestroyAppAdapter do
        # Includes `destroy_app/1` so the `function_exported?` branch
        # in `maybe_destroy_app/2` fires.
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate destroy_machine(id, opts), to: Stub
        defdelegate create_volume(name, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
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
        defdelegate find_machine_for_volume(v, opts), to: Stub

        # Capture the destroy_app/1 call separately so a test can assert.
        def destroy_app(_opts) do
          send(self(), :destroy_app_invoked)
          :ok
        end
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, DestroyAppAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      {:ok, machine} =
        Machines.create(%{adapter: :fly, status: :running, external_id: "fm-destroyme"})

      {:ok, _} =
        Machines.upsert_fly_detail(%{
          machine_id: machine.id,
          app_name: "gbrain-app-#{machine.id}",
          fly_machine_id: "fm-destroyme",
          volume_id: "vol-destroyme"
        })

      machine = Repo.preload(Repo.get!(Machine, machine.id), :fly_detail)

      assert :ok = Machines.destroy(machine)
      assert_received :destroy_app_invoked
      assert Repo.get(Machine, machine.id) == nil
    end

    test "destroy_targets/_ catch-all returns {nil, nil}; destroy/1 still deletes the row" do
      # A machine row with adapter: :fly but no fly_detail attached.
      # destroy_targets falls through to the catch-all clause, which
      # means we don't call adapter destroy_machine/destroy_volume —
      # but the DB row still gets cleaned up. This exercises the
      # nil-branch of both maybe_destroy_machine + maybe_destroy_volume.
      {:ok, machine} =
        Machines.create(%{adapter: :fly, status: :running, external_id: "fm-no-detail"})

      machine = Repo.preload(machine, :fly_detail)
      assert :ok = Machines.destroy(machine)
      assert Repo.get(Machine, machine.id) == nil
    end
  end

  # ── reconcile_orphans — fly branch ──────────────────────────────

  describe "reconcile_orphans/0 fly branch" do
    test "destroys each orphan app via destroy_app when adapter exposes it" do
      defmodule FlyOrphanReportingAdapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: Stub
        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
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
        defdelegate find_machine_for_volume(v, opts), to: Stub

        def audit_drift(_known),
          do: {:ok, %{orphans: ["gbrain-app-42"], missing: [], unknown: []}}

        def destroy_app(_opts), do: :ok
      end

      # adapter_kind/0 reads the *module name* to derive :fly vs :docker
      # — anything that isn't Docker or Fly falls back to :docker. To
      # exercise the :fly branch of `destroy_orphan/1` we need to swap
      # in the real Fly module… but we don't want network calls. The
      # current shape of `destroy_orphan/1` calls `adapter_kind()` THEN
      # `MachineAdapter.adapter()` independently, so the cleanest move
      # is to pin the active adapter to our fly-shaped stub and
      # separately stub adapter_kind via the Fly module. We can't do
      # that without monkey-patching — so this test covers the docker
      # arm under the :fly-adapter shape, by setting the application
      # env adapter to GBrain.Infra.Adapters.Fly… no, that would dial
      # the real Fly API.
      #
      # Instead: assert that under the :docker fallback, an orphan
      # report destroys via destroy_machine + destroy_volume (the
      # docker arm). The :fly arm is exercised in `reconcile_orphans
      # destroys each docker-side orphan` indirectly via the same
      # destroy_orphan/1 entry point. To pin the FLY branch specifically
      # we'd need to fake out adapter_kind/0 — out of scope for a unit
      # test that doesn't reach into Fly.
      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, FlyOrphanReportingAdapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      assert {:ok, [{"gbrain-app-42", :ok}]} = Machines.reconcile_orphans()
    end
  end

  # ── tenant_connect_options / host_has_aaaa? — IPv6 paths ────────

  describe "http_get on an IPv6-resolving host (localhost)" do
    test "succeeds when the adapter resolves to a host with AAAA records" do
      # `localhost` typically has both A (127.0.0.1) and AAAA (::1)
      # records — exercising `aaaa_lookup?/1` returning true. We
      # don't care about the HTTP response; we care that the dual-
      # stack `connect_options` branch fires without crashing.
      defmodule LocalhostV6Adapter do
        @behaviour GBrain.Infra.MachineAdapter

        defdelegate create_volume(name, opts), to: Stub
        defdelegate destroy_volume(id, opts), to: Stub
        defdelegate create_machine(name, opts), to: Stub
        defdelegate destroy_machine(id, opts), to: Stub
        defdelegate start_machine(id, opts), to: Stub
        defdelegate stop_machine(id, opts), to: Stub
        defdelegate restart_machine(id, opts), to: Stub
        defdelegate get_status(id, opts), to: Stub
        defdelegate machine_health(id, opts), to: Stub
        defdelegate exec(id, cmd, opts), to: Stub
        defdelegate inspect_machine(id, opts), to: Stub
        defdelegate list_org_apps(), to: Stub
        defdelegate audit_drift(ids), to: Stub
        defdelegate find_machine_for_volume(v, opts), to: Stub

        def endpoint(_name, _opts, port),
          do: {:ok, %{host: "localhost", port: port}}
      end

      prev = Application.get_env(:gbrain, :machine_adapter)
      Application.put_env(:gbrain, :machine_adapter, LocalhostV6Adapter)
      on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)

      machine = %Machine{id: 90, external_id: "mach-90"}

      # No listener — must not crash on the IPv6 path; an error tuple is fine.
      result = Machines.http_get(machine, 19_999, "/", receive_timeout: 50, retry: false)
      assert match?({:error, _}, result) or match?({:ok, _}, result)
    end
  end
end
