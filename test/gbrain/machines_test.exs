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
end
